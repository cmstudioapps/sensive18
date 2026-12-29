'use strict';

// Helpers puros da sensive18, separados do index.js para poderem ser testados
// sem carregar os modelos de IA (nem as dependências nativas). Nada aqui é API
// pública: quem usa a lib continua importando só o index.js.

const path = require('path');
const { pathToFileURL } = require('url');

const TAMANHO_MAXIMO_DOWNLOAD_IMAGEM = 10 * 1024 * 1024;
const TAMANHO_MAXIMO_ENTRADA_IMAGEM = 25 * 1024 * 1024;
const FRAMES_MAXIMOS = 60;

// ---------------------------------------------------------------------------
// SSRF: host privado/loopback/link-local/metadata
// ---------------------------------------------------------------------------

function ipv4ParaNumero(ip) {
    const partes = ip.split('.');
    if (partes.length !== 4) return null;
    let numero = 0;
    for (const parte of partes) {
        if (!/^\d{1,3}$/.test(parte)) return null;
        const valor = Number(parte);
        if (valor > 255) return null;
        numero = numero * 256 + valor;
    }
    return numero >>> 0;
}

function ipv4EmFaixa(numero, base, prefixo) {
    const mascara = prefixo === 0 ? 0 : (0xffffffff << (32 - prefixo)) >>> 0;
    return (numero & mascara) === (ipv4ParaNumero(base) & mascara);
}

const FAIXAS_IPV4_NAO_PUBLICAS = [
    ['0.0.0.0', 8],        // "esta rede" / não especificado
    ['10.0.0.0', 8],       // privado
    ['100.64.0.0', 10],    // CGNAT
    ['127.0.0.0', 8],      // loopback
    ['169.254.0.0', 16],   // link-local (inclui metadata 169.254.169.254)
    ['172.16.0.0', 12],    // privado
    ['192.0.0.0', 24],     // reservado IETF
    ['192.0.2.0', 24],     // TEST-NET-1
    ['192.88.99.0', 24],   // 6to4 relay (depreciado)
    ['192.168.0.0', 16],   // privado
    ['198.18.0.0', 15],    // benchmark
    ['198.51.100.0', 24],  // TEST-NET-2
    ['203.0.113.0', 24],   // TEST-NET-3
    ['224.0.0.0', 4],      // multicast
    ['240.0.0.0', 4]       // reservado (inclui 255.255.255.255)
];

function ehIpv4NaoPublico(ip) {
    const numero = ipv4ParaNumero(ip);
    if (numero === null) return false;
    return FAIXAS_IPV4_NAO_PUBLICAS.some(([base, prefixo]) => ipv4EmFaixa(numero, base, prefixo));
}

function ehIpv6NaoPublico(ip) {
    const endereco = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    if (endereco === '::' || endereco === '::1') return true;
    // IPv4 mapeado (::ffff:127.0.0.1) — julga pelo IPv4 embutido.
    const mapeado = endereco.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapeado) return ehIpv4NaoPublico(mapeado[1]);
    const primeiroGrupo = endereco.split(':')[0];
    if (primeiroGrupo === '') return true; // começa com :: e não é público conhecido
    const valor = parseInt(primeiroGrupo, 16);
    if (Number.isNaN(valor)) return false;
    if ((valor & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((valor & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((valor & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (endereco.startsWith('2001:db8:') || endereco === '2001:db8::') return true; // documentação
    return false;
}

// Hostname literal (sem resolver DNS). Nome público que resolve para IP
// privado (DNS rebinding) NÃO é detectado aqui — isso exigiria fixar o IP na
// conexão; está documentado no README como resíduo conhecido.
function ehHostNaoPublico(hostname) {
    if (!hostname) return true;
    const host = hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
    if (host.includes(':')) return ehIpv6NaoPublico(host);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return ehIpv4NaoPublico(host);
    // Nome sem ponto (instance-data, nome de serviço interno/docker) só
    // resolve dentro de rede privada — URL pública de imagem tem domínio.
    if (!host.includes('.')) return true;
    return false;
}

function validarUrlImagem(urlBruta, { allowPrivateImageUrls = false } = {}) {
    let url;
    try {
        url = new URL(urlBruta);
    } catch (e) {
        throw new Error('Link de imagem inválido.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Protocolo de link inválido para imagem: apenas http e https são suportados.');
    }
    if (!allowPrivateImageUrls && ehHostNaoPublico(url.hostname)) {
        throw new Error('Link de imagem aponta para endereço privado/interno e foi recusado (proteção SSRF). Se o seu servidor busca imagens da própria rede de propósito, ligue config({ allowPrivateImageUrls: true }).');
    }
    return url;
}

// ---------------------------------------------------------------------------
// Download com limite real de memória
// ---------------------------------------------------------------------------

async function lerCorpoLimitado(resposta, limiteBytes) {
    if (!resposta.body || typeof resposta.body.getReader !== 'function') {
        // Ambiente sem stream no fetch: cai para arrayBuffer, mas ainda confere.
        const buffer = Buffer.from(await resposta.arrayBuffer());
        if (buffer.length > limiteBytes) {
            throw new Error(`A imagem do link excede o limite de ${Math.round(limiteBytes / (1024 * 1024))}MB.`);
        }
        return buffer;
    }
    const leitor = resposta.body.getReader();
    const pedacos = [];
    let total = 0;
    for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        total += value.byteLength;
        if (total > limiteBytes) {
            try { await leitor.cancel(); } catch (e) { /* corpo já era */ }
            throw new Error(`A imagem do link excede o limite de ${Math.round(limiteBytes / (1024 * 1024))}MB.`);
        }
        pedacos.push(Buffer.from(value));
    }
    return Buffer.concat(pedacos, total);
}

function contentTypeEhImagem(contentType) {
    if (!contentType) return true; // ausente: quem decide é o decoder, como antes
    return contentType.trim().toLowerCase().startsWith('image/');
}

// ---------------------------------------------------------------------------
// Entrada local
// ---------------------------------------------------------------------------

function ehCaminhoUNC(caminho) {
    return /^\\\\/.test(caminho) || /^\/\//.test(caminho);
}

function validarTamanhoEntrada(tamanhoBytes) {
    if (tamanhoBytes > TAMANHO_MAXIMO_ENTRADA_IMAGEM) {
        throw new Error(`A imagem excede o limite de ${Math.round(TAMANHO_MAXIMO_ENTRADA_IMAGEM / (1024 * 1024))}MB para entrada local/base64/Buffer.`);
    }
}

// ---------------------------------------------------------------------------
// Vídeo: frames
// ---------------------------------------------------------------------------

function validarFrames(frames) {
    if (frames === undefined) return 3;
    if (typeof frames !== 'number' || !Number.isInteger(frames) || frames < 1 || frames > FRAMES_MAXIMOS) {
        throw new Error(`options.frames deve ser um número inteiro entre 1 e ${FRAMES_MAXIMOS}.`);
    }
    return frames;
}

function timestampsDosFrames(quantidade) {
    if (quantidade === 1) return ['50%'];
    const timestamps = [];
    const step = 80 / Math.max(1, quantidade - 1);
    for (let i = 0; i < quantidade; i++) timestamps.push(`${Math.round(10 + i * step)}%`);
    return timestamps;
}

// ---------------------------------------------------------------------------
// Perspective
// ---------------------------------------------------------------------------

function montarPayloadPerspective(texto) {
    return JSON.stringify({
        comment: { text: texto },
        languages: ['pt', 'en'],
        requestedAttributes: { TOXICITY: {}, SEVERE_TOXICITY: {}, INSULT: {}, PROFANITY: {}, THREAT: {} },
        // Sem isto o default da API é armazenar o comentário; texto de usuário
        // (inclusive vindo de OCR/transcrição) não deve ficar guardado no Google.
        doNotStore: true
    });
}

function extrairScoresPerspective(resposta) {
    const scores = resposta && resposta.attributeScores;
    const ler = (nome) => {
        const valor = scores && scores[nome] && scores[nome].summaryScore && scores[nome].summaryScore.value;
        return typeof valor === 'number' && Number.isFinite(valor) ? valor : null;
    };
    const toxicityScore = ler('TOXICITY');
    const severeToxicityScore = ler('SEVERE_TOXICITY');
    const threatScore = ler('THREAT');
    const insultScore = ler('INSULT');
    const profanityScore = ler('PROFANITY');
    // Os três que sempre foram exigidos: sem eles a resposta está malformada e
    // o chamador deve cair para o fallback (degradado), não fingir que deu certo.
    if (toxicityScore === null || severeToxicityScore === null || threatScore === null) {
        throw new Error('Resposta do Perspective sem attributeScores utilizável.');
    }
    const presentes = [toxicityScore, severeToxicityScore, threatScore, insultScore, profanityScore]
        .filter((v) => v !== null);
    return {
        toxicityScore,
        severeToxicityScore,
        threatScore,
        insultScore,
        profanityScore,
        worstScore: Math.max(...presentes)
    };
}

// ---------------------------------------------------------------------------
// Modelos: memoização da Promise de carga
// ---------------------------------------------------------------------------

// Sem isto, N chamadas simultâneas na estreia disparam N cargas do mesmo
// modelo. Em rejeição a Promise é esquecida, para a próxima chamada tentar
// de novo (falha de rede na primeira vez não pode condenar o processo).
function memoizarLoader(carregar) {
    let promessa = null;
    function obter() {
        if (!promessa) {
            promessa = Promise.resolve().then(carregar).catch((erro) => {
                promessa = null;
                throw erro;
            });
        }
        return promessa;
    }
    // Para liberarModelos(): esquece a carga atual e devolve a Promise dela
    // (quem chama decide se dispõe o modelo resolvido).
    obter.esquecer = () => {
        const atual = promessa;
        promessa = null;
        return atual;
    };
    return obter;
}

// Fila serial por modelo: instância compartilhada (Human/CLIP/Whisper/NSFW)
// não foi feita para inferência simultânea — chamadas paralelas esperam a vez
// em vez de disputar o mesmo estado interno. Erro de uma não trava as outras.
function criarFila() {
    let cauda = Promise.resolve();
    return function enfileirar(tarefa) {
        const execucao = cauda.then(tarefa, tarefa);
        cauda = execucao.then(() => {}, () => {});
        return execucao;
    };
}

// ---------------------------------------------------------------------------
// Texto offline: busca no dicionário sem depender de acento/caixa
// ---------------------------------------------------------------------------

// Normaliza para busca (minúsculas, sem diacríticos) mantendo o mapa de
// índices para o texto original, para censurar no lugar certo.
function normalizarParaBusca(texto) {
    let normalizado = '';
    const mapa = [];
    for (let i = 0; i < texto.length; i++) {
        const semAcento = texto[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        for (const caractere of semAcento) {
            normalizado += caractere;
            mapa.push(i);
        }
    }
    return { normalizado, mapa };
}

function escaparRegex(texto) {
    return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Encontra palavras E frases do dicionário, com ou sem acento no texto
// ("cú" e "cu" são a mesma entrada). Devolve o que achou (na forma do
// dicionário) e o texto original com os trechos censurados.
const cacheDicionarios = new WeakMap();
function analisarDicionario(texto, listaProibida) {
    const { normalizado, mapa } = normalizarParaBusca(texto);
    // Preparar 5 mil entradas a cada chamada seria desperdício: cacheia pela
    // identidade da lista (quem muda o dicionário passa uma lista nova).
    let preparadas = cacheDicionarios.get(listaProibida);
    if (!preparadas) {
        const unicas = [...new Set(listaProibida.map(e => normalizarParaBusca(String(e)).normalizado.trim()).filter(Boolean))];
        preparadas = {
            palavras: new Set(unicas.filter(e => !e.includes(' '))),
            frases: unicas.filter(e => e.includes(' ')).sort((a, b) => b.length - a.length)
        };
        cacheDicionarios.set(listaProibida, preparadas);
    }
    const encontradas = [];
    const intervalos = [];
    // Frases primeiro (longa antes da palavra solta que ela contém)
    for (const entrada of preparadas.frases) {
        const padrao = new RegExp(`(?<![a-z0-9])${escaparRegex(entrada)}(?![a-z0-9])`, 'g');
        let achado;
        while ((achado = padrao.exec(normalizado)) !== null) {
            const inicio = achado.index;
            const fim = inicio + entrada.length;
            if (intervalos.some(([a, b]) => inicio < b && fim > a)) continue;
            intervalos.push([inicio, fim]);
            encontradas.push(entrada);
        }
    }
    // Palavras soltas por token, sem regex por entrada (5 mil regex por
    // chamada custava ~8ms; token + Set é ordens de magnitude mais barato)
    const tokenRegex = /[a-z0-9]+/g;
    let token;
    while ((token = tokenRegex.exec(normalizado)) !== null) {
        if (!preparadas.palavras.has(token[0])) continue;
        const inicio = token.index;
        const fim = inicio + token[0].length;
        if (intervalos.some(([a, b]) => inicio < b && fim > a)) continue;
        intervalos.push([inicio, fim]);
        encontradas.push(token[0]);
    }
    const caracteres = [...texto];
    for (const [inicio, fim] of intervalos) {
        for (let i = inicio; i < fim; i++) {
            const original = mapa[i];
            if (caracteres[original] !== ' ') caracteres[original] = '*';
        }
    }
    return {
        isSafe: encontradas.length === 0,
        badWordsFound: [...new Set(encontradas)],
        censoredText: caracteres.join('')
    };
}

// ---------------------------------------------------------------------------
// Windows / ambiente
// ---------------------------------------------------------------------------

// 'file://' + path.join(...) gera file://C:\Users\... no Windows (barras
// invertidas), que o carregador de modelos não aceita. pathToFileURL monta a
// URL certa em cada sistema.
function urlDosModelosHuman(entryDoPacote) {
    const pastaModelos = path.join(path.dirname(path.dirname(entryDoPacote)), 'models');
    // pathToFileURL codifica espaço como %20, mas o carregador de arquivos
    // do tfjs-node não decodifica: pasta com espaço no caminho (ex.:
    // "scanETE piloto") virava "modelo não existe". Espaço literal resolve
    // sem voltar às barras invertidas do Windows.
    return pathToFileURL(pastaModelos).href.replace(/%20/g, ' ');
}

function comandoInstalarSharp(platform, arch) {
    if (platform === 'linux') {
        return `npm install --platform=linux --arch=${arch} sharp --legacy-peer-deps`;
    }
    // Windows/macOS: o sharp tem binário pronto para a própria plataforma;
    // mandar o comando de Linux aqui só quebra a instalação de novo.
    return 'npm install sharp --legacy-peer-deps';
}

module.exports = {
    TAMANHO_MAXIMO_DOWNLOAD_IMAGEM,
    TAMANHO_MAXIMO_ENTRADA_IMAGEM,
    FRAMES_MAXIMOS,
    ehHostNaoPublico,
    validarUrlImagem,
    lerCorpoLimitado,
    contentTypeEhImagem,
    ehCaminhoUNC,
    validarTamanhoEntrada,
    validarFrames,
    timestampsDosFrames,
    montarPayloadPerspective,
    extrairScoresPerspective,
    memoizarLoader,
    criarFila,
    normalizarParaBusca,
    analisarDicionario,
    urlDosModelosHuman,
    comandoInstalarSharp
};
