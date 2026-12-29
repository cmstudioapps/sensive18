'use strict';

// Testes dos helpers puros (internos.js) — rodam sem baixar modelo nem
// instalar dependência nativa: `npm test`.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const internos = require('./internos');

test('SSRF: hosts privados/loopback/metadata são recusados', () => {
    const recusados = [
        'http://localhost/foto.jpg',
        'http://127.0.0.1/foto.jpg',
        'http://10.0.0.5/foto.jpg',
        'http://172.16.1.1/foto.jpg',
        'http://172.31.255.255/foto.jpg',
        'http://192.168.1.10/foto.jpg',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::1]/foto.jpg',
        'http://[fe80::1]/foto.jpg',
        'http://[fd00::1]/foto.jpg',
        'http://[::ffff:127.0.0.1]/foto.jpg',
        'http://servidor.local/foto.jpg',
        'http://0.0.0.0/foto.jpg',
        'http://instance-data/foto.jpg',
        'http://2130706433/foto.jpg',
        'http://0x7f000001/foto.jpg'
    ];
    for (const url of recusados) {
        assert.throws(() => internos.validarUrlImagem(url), /SSRF/, url);
    }
});

test('SSRF: host público passa; opt-out libera rede interna de propósito', () => {
    assert.equal(internos.validarUrlImagem('https://exemplo.com/foto.jpg').hostname, 'exemplo.com');
    assert.equal(internos.validarUrlImagem('http://8.8.8.8/foto.jpg').hostname, '8.8.8.8');
    assert.equal(internos.validarUrlImagem('http://172.32.0.1/foto.jpg').hostname, '172.32.0.1');
    assert.equal(
        internos.validarUrlImagem('http://192.168.1.10/foto.jpg', { allowPrivateImageUrls: true }).hostname,
        '192.168.1.10'
    );
    assert.throws(() => internos.validarUrlImagem('file:///etc/passwd'), /Protocolo/);
    assert.throws(() => internos.validarUrlImagem('não é url'), /inválido/);
});

test('download: corpo maior que o limite é cortado durante a leitura', async () => {
    const pedaco = new Uint8Array(1024);
    let entregues = 0;
    const resposta = {
        body: {
            getReader() {
                return {
                    async read() {
                        entregues++;
                        if (entregues > 100) return { done: true };
                        return { done: false, value: pedaco };
                    },
                    async cancel() {}
                };
            }
        }
    };
    await assert.rejects(() => internos.lerCorpoLimitado(resposta, 4096), /excede o limite/);
    // Cortou cedo: não leu os 100 pedaços inteiros para só depois reclamar.
    assert.ok(entregues <= 6, `leu ${entregues} pedaços`);
});

test('download: corpo dentro do limite volta inteiro', async () => {
    const resposta = new Response(Buffer.from('foto-fake'));
    const buffer = await internos.lerCorpoLimitado(resposta, 1024);
    assert.equal(buffer.toString(), 'foto-fake');
});

test('content-type de imagem é case-insensitive', () => {
    assert.equal(internos.contentTypeEhImagem('Image/PNG'), true);
    assert.equal(internos.contentTypeEhImagem('image/jpeg; charset=binary'), true);
    assert.equal(internos.contentTypeEhImagem(null), true);
    assert.equal(internos.contentTypeEhImagem('text/html'), false);
});

test('caminho UNC é reconhecido (Windows e forma com barras normais)', () => {
    assert.equal(internos.ehCaminhoUNC('\\\\servidor\\share\\foto.jpg'), true);
    assert.equal(internos.ehCaminhoUNC('//servidor/share/foto.jpg'), true);
    assert.equal(internos.ehCaminhoUNC('/home/caio/foto.jpg'), false);
    assert.equal(internos.ehCaminhoUNC('C:\\Users\\caio\\foto.jpg'), false);
});

test('frames: padrão 3, faixa válida, resto é erro claro (Infinity não trava)', () => {
    assert.equal(internos.validarFrames(undefined), 3);
    assert.equal(internos.validarFrames(1), 1);
    assert.equal(internos.validarFrames(60), 60);
    for (const invalido of [0, -1, 2.5, NaN, Infinity, 61, '3', null]) {
        assert.throws(() => internos.validarFrames(invalido), /options\.frames/, String(invalido));
    }
    assert.deepEqual(internos.timestampsDosFrames(1), ['50%']);
    assert.deepEqual(internos.timestampsDosFrames(3), ['10%', '50%', '90%']);
});

test('Perspective: payload leva doNotStore e Content-Length é em bytes', () => {
    const payload = internos.montarPayloadPerspective('Você é um otário, vou te pegar na saída!');
    const objeto = JSON.parse(payload);
    assert.equal(objeto.doNotStore, true);
    assert.ok(Buffer.byteLength(payload) > payload.length, 'texto acentuado: bytes > caracteres');
});

test('Perspective: scores extraídos e pior score considera insult/profanity', () => {
    const resposta = {
        attributeScores: {
            TOXICITY: { summaryScore: { value: 0.2 } },
            SEVERE_TOXICITY: { summaryScore: { value: 0.1 } },
            THREAT: { summaryScore: { value: 0.3 } },
            INSULT: { summaryScore: { value: 0.9 } },
            PROFANITY: { summaryScore: { value: 0.4 } }
        }
    };
    const scores = internos.extrairScoresPerspective(resposta);
    assert.equal(scores.worstScore, 0.9);
    assert.equal(scores.insultScore, 0.9);
    assert.throws(() => internos.extrairScoresPerspective({}), /attributeScores/);
    assert.throws(() => internos.extrairScoresPerspective(null), /attributeScores/);
});

test('loader memoizado: chamadas simultâneas carregam uma vez só', async () => {
    let cargas = 0;
    const obter = internos.memoizarLoader(async () => {
        cargas++;
        await new Promise((r) => setTimeout(r, 10));
        return { modelo: true };
    });
    const [a, b, c] = await Promise.all([obter(), obter(), obter()]);
    assert.equal(cargas, 1);
    assert.equal(a, b);
    assert.equal(b, c);
});

test('loader memoizado: falha permite tentar de novo', async () => {
    let tentativas = 0;
    const obter = internos.memoizarLoader(async () => {
        tentativas++;
        if (tentativas === 1) throw new Error('rede caiu');
        return 'ok';
    });
    await assert.rejects(() => obter(), /rede caiu/);
    assert.equal(await obter(), 'ok');
    assert.equal(tentativas, 2);
});

test('URL dos modelos do Human é file URL válida (sem barra invertida)', () => {
    const entry = path.join(__dirname, 'node_modules', '@vladmandic', 'human', 'dist', 'human.node.js');
    const url = internos.urlDosModelosHuman(entry);
    const esperado = pathToFileURL(path.join(__dirname, 'node_modules', '@vladmandic', 'human', 'models')).href;
    assert.equal(url, esperado);
    assert.ok(url.startsWith('file:///'));
    assert.ok(!url.includes('\\'));
});

test('comando do sharp respeita a plataforma', () => {
    assert.match(internos.comandoInstalarSharp('linux', 'x64'), /--platform=linux --arch=x64/);
    assert.doesNotMatch(internos.comandoInstalarSharp('win32', 'x64'), /linux/);
    assert.doesNotMatch(internos.comandoInstalarSharp('darwin', 'arm64'), /linux/);
});

test('teto de entrada local/base64/Buffer', () => {
    internos.validarTamanhoEntrada(1024);
    assert.throws(
        () => internos.validarTamanhoEntrada(internos.TAMANHO_MAXIMO_ENTRADA_IMAGEM + 1),
        /excede o limite/
    );
});

test('fila serializa inferência e erro não trava as próximas', async () => {
    const fila = internos.criarFila();
    const ordem = [];
    const tarefa = (nome, ms, falhar) => fila(async () => {
        ordem.push(`inicio-${nome}`);
        await new Promise(r => setTimeout(r, ms));
        ordem.push(`fim-${nome}`);
        if (falhar) throw new Error('falhou');
        return nome;
    });
    const resultados = await Promise.allSettled([tarefa('a', 20, true), tarefa('b', 1, false)]);
    assert.deepEqual(ordem, ['inicio-a', 'fim-a', 'inicio-b', 'fim-b']);
    assert.equal(resultados[0].status, 'rejected');
    assert.equal(resultados[1].value, 'b');
});

test('dicionário: acento não é bypass e frase é encontrada/censurada', () => {
    const lista = ['cu', 'filho da puta', 'puta'];
    const r = internos.analisarDicionario('Vai tomar no seu cú, filho da puta!', lista);
    assert.equal(r.isSafe, false);
    assert.deepEqual(r.badWordsFound.sort(), ['cu', 'filho da puta']);
    assert.equal(r.censoredText, 'Vai tomar no seu **, ***** ** ****!');
    assert.equal(internos.analisarDicionario('bom dia, tudo bem?', lista).isSafe, true);
    // palavra dentro de outra não conta
    assert.equal(internos.analisarDicionario('o documento chegou', lista).isSafe, true);
});

test('memoizarLoader.esquecer força recarga', async () => {
    let cargas = 0;
    const obter = internos.memoizarLoader(async () => ++cargas);
    assert.equal(await obter(), 1);
    assert.equal(await obter(), 1);
    obter.esquecer();
    assert.equal(await obter(), 2);
});
