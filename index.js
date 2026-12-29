const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const leoProfanity = require('leo-profanity');
const internos = require('./internos');

// Dependências de mídia são lazy: quem só usa texto/dicionário não pode ter o
// require('sensive18') derrubado por um binário de ffmpeg/OCR/NSFW quebrado.
let nsfwjsCache = null;
function getNsfwjs() {
    if (!nsfwjsCache) nsfwjsCache = require('nsfwjs');
    return nsfwjsCache;
}
let ffmpegCache = null;
function getFfmpeg() {
    if (!ffmpegCache) {
        ffmpegCache = require('fluent-ffmpeg');
        ffmpegCache.setFfmpegPath(require('ffmpeg-static'));
    }
    return ffmpegCache;
}
let tesseractCache = null;
function getTesseract() {
    if (!tesseractCache) tesseractCache = require('tesseract.js');
    return tesseractCache;
}
let waveFileCache = null;
function getWaveFile() {
    if (!waveFileCache) waveFileCache = require('wavefile').WaveFile;
    return waveFileCache;
}

let transformersCore = null;
function getTransformers() {
    if (!transformersCore) {
        try {
            transformersCore = require('@xenova/transformers');
            transformersCore.env.allowLocalModels = true;
            transformersCore.env.useBrowserCache = false;
        } catch (error) {
            console.error(`\n[Sensive18] Falha crítica de ambiente: O motor de Inteligência Artificial Local ("@xenova/transformers") não pôde ser inicializado porque uma de suas dependências nativas (geralmente o "sharp") falhou ao instalar (ex: bloqueio de rede).\n\n--> COMO RESOLVER: Rode o comando abaixo no terminal do seu projeto:\n    ${internos.comandoInstalarSharp(process.platform, process.arch)}\n\nAviso: O sistema continuará funcionando no modo offline (Dicionários) sem interrupções.\n`);
            throw new Error('Dependência nativa do motor Xenova/Sharp ausente ou corrompida.');
        }
    }
    return transformersCore;
}

// ==========================================
// BACKEND DE TENSORES
// ==========================================

// @tensorflow/tfjs-node é um binário nativo (.node) atrelado à ABI do Node em que foi
// instalado — carregá-lo é o que trava apps Electron empacotados (ABI diferente do Node do
// sistema, sem rebuild específico). Por isso o require é lazy: só acontece na primeira vez
// que alguma função realmente precisa dele, em vez de travar o `require('sensive18')`
// inteiro mesmo em apps que nunca usam NSFW/rosto.
let tfNode = null;
function getTfNode() {
    if (!tfNode) tfNode = require('@tensorflow/tfjs-node');
    return tfNode;
}

// O pacote @vladmandic/human também precisa ser lazy pelo mesmo motivo: a build padrão
// (dist/human.node.js) já importa @tensorflow/tfjs-node embutido dentro dela mesma — ou
// seja, um simples `require('@vladmandic/human')` no topo do arquivo já carregava o
// binário nativo, independente de qualquer configuração nossa.
let humanCoreCache = null;
function getHumanCore() {
    if (!humanCoreCache) {
        const mod = require('@vladmandic/human');
        humanCoreCache = mod.default || mod;
    }
    return humanCoreCache;
}

let currentConfig = {
    threshold: 0.8,
    perspectiveApiKey: null,
    perspectiveThreshold: 0.75,
    useLocalToxicity: false,
    keepModelsInMemory: false,
    // Por padrão, link de imagem para endereço privado/interno é recusado
    // (proteção SSRF). Ligue só se o seu servidor busca imagens da própria
    // rede de propósito (ex.: câmera/IP interno confiável).
    allowPrivateImageUrls: false
};

// ==========================================
// CARREGAMENTO DE DICIONÁRIOS (TEXTO OFFLINE)
// ==========================================
let dictionaryList = [];
try {
    const enMassiveText = fs.readFileSync(path.join(__dirname, 'dict_en_massive.json'), 'utf8');
    const enExtraText = fs.readFileSync(path.join(__dirname, 'dict_en.txt'), 'utf8');
    const ptText = fs.readFileSync(path.join(__dirname, 'dict_pt.txt'), 'utf8');

    const enMassiveWords = JSON.parse(enMassiveText);
    const enExtraWords = enExtraText.split('\n').map(w => w.trim().toLowerCase()).filter(w => w.length > 0);
    const ptWords = ptText.split('\n').map(w => w.trim().toLowerCase()).filter(w => w.length > 0);

    const badWords = [...new Set([...enMassiveWords, ...enExtraWords, ...ptWords])];
    
    leoProfanity.clearList();
    leoProfanity.add(badWords);
    dictionaryList = leoProfanity.list();
} catch (e) {
    console.error('Sensive18: Aviso - Erro ao carregar dicionários massivos de palavrões:', e.message);
}

// ==========================================
// INICIALIZAÇÃO E CONFIGURAÇÃO
// ==========================================
// Cada loader memoiza a Promise de carga (internos.memoizarLoader): chamadas
// simultâneas na estreia compartilham uma carga só, e falha permite retry.
const getNsfwModel = internos.memoizarLoader(async () => {
    getTfNode(); // backend nativo registrado antes do warmup do modelo
    return getNsfwjs().load();
});

const getHumanModel = internos.memoizarLoader(async () => {
    // require.resolve acha o pacote onde quer que o npm tenha colocado ele (hoisted no
    // node_modules raiz do consumidor, ou aninhado aqui dentro) — path.join(__dirname, 'node_modules', ...)
    // só funcionava no segundo caso, e quebrava silenciosamente (modelo nunca carregava) no primeiro.
    // Não dá pra resolver '@vladmandic/human/package.json' direto: o "exports" do pacote não
    // expõe esse subpath. Em vez disso, resolve o entrypoint (dist/human.node.js) e sobe um nível.
    // A URL sai de pathToFileURL: 'file://' + path.join gerava file://C:\... no Windows.
    const humanEntry = require.resolve('@vladmandic/human');
    const modelPath = internos.urlDosModelosHuman(humanEntry);

    getTfNode(); // garante que o backend tensorflow (nativo) já está registrado

    const humanCore = getHumanCore();
    const HumanClass = humanCore.Human || humanCore;

    const modelo = new HumanClass({
        backend: 'tensorflow', modelBasePath: modelPath,
        face: { enabled: true, detector: { return: true }, mesh: { enabled: false }, iris: { enabled: false }, emotion: { enabled: false }, description: { enabled: true } },
        body: { enabled: false }, hand: { enabled: false }, object: { enabled: false }, gesture: { enabled: false }, segmentation: { enabled: false }
    });
    await modelo.load();
    return modelo;
});

// Uma fila serial por modelo compartilhado: inferência simultânea na mesma
// instância disputa estado interno; enfileirar é o comportamento seguro.
const filaNsfw = internos.criarFila();
const filaHuman = internos.criarFila();
const filaWhisper = internos.criarFila();
const filaClip = internos.criarFila();

const getTranscriberModel = internos.memoizarLoader(async () => {
    const { pipeline } = getTransformers();
    return pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny');
});

function config(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('config espera um objeto de opções.');
    }
    const validarLimiar = (nome, valor) => {
        if (typeof valor !== 'number' || !Number.isFinite(valor) || valor < 0 || valor > 1) {
            throw new Error(`config.${nome} deve ser um número finito entre 0 e 1.`);
        }
    };
    const validarBooleano = (nome, valor) => {
        if (typeof valor !== 'boolean') throw new Error(`config.${nome} deve ser true ou false.`);
    };
    if (options.threshold !== undefined) { validarLimiar('threshold', options.threshold); currentConfig.threshold = options.threshold; }
    if (options.perspectiveApiKey !== undefined) {
        if (options.perspectiveApiKey !== null && typeof options.perspectiveApiKey !== 'string') {
            throw new Error('config.perspectiveApiKey deve ser uma string ou null.');
        }
        currentConfig.perspectiveApiKey = options.perspectiveApiKey;
    }
    if (options.perspectiveThreshold !== undefined) { validarLimiar('perspectiveThreshold', options.perspectiveThreshold); currentConfig.perspectiveThreshold = options.perspectiveThreshold; }
    if (options.useLocalToxicity !== undefined) { validarBooleano('useLocalToxicity', options.useLocalToxicity); currentConfig.useLocalToxicity = options.useLocalToxicity; }
    if (options.keepModelsInMemory !== undefined) { validarBooleano('keepModelsInMemory', options.keepModelsInMemory); currentConfig.keepModelsInMemory = options.keepModelsInMemory; }
    if (options.allowPrivateImageUrls !== undefined) {
        if (typeof options.allowPrivateImageUrls !== 'boolean') {
            throw new Error('config.allowPrivateImageUrls deve ser true ou false.');
        }
        currentConfig.allowPrivateImageUrls = options.allowPrivateImageUrls;
    }
}

function pareceBase64Puro(str) {
    return /^[A-Za-z0-9+/]+={0,2}$/.test(str) && str.length % 4 === 0 && str.length > 100;
}

async function baixarImagemDeLink(urlBruta) {
    // Redirect é seguido manualmente (máx. 5) para revalidar cada destino:
    // um link público redirecionando para a rede interna é SSRF do mesmo jeito.
    let url = internos.validarUrlImagem(urlBruta, currentConfig);
    for (let salto = 0; salto <= 5; salto++) {
        const resposta = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'manual' });
        if (resposta.status >= 300 && resposta.status < 400) {
            const destino = resposta.headers.get('location');
            if (!destino) throw new Error(`Falha ao baixar imagem do link (HTTP ${resposta.status} sem destino).`);
            if (salto === 5) throw new Error('O link da imagem redireciona vezes demais.');
            url = internos.validarUrlImagem(new URL(destino, url).href, currentConfig);
            continue;
        }
        if (!resposta.ok) {
            throw new Error(`Falha ao baixar imagem do link (HTTP ${resposta.status}).`);
        }
        const contentType = resposta.headers.get('content-type');
        if (!internos.contentTypeEhImagem(contentType)) {
            throw new Error(`O link não aponta para uma imagem (content-type: ${contentType}).`);
        }
        const contentLength = resposta.headers.get('content-length');
        if (contentLength && parseInt(contentLength, 10) > internos.TAMANHO_MAXIMO_DOWNLOAD_IMAGEM) {
            throw new Error('A imagem do link excede o limite de 10MB.');
        }
        // Leitura em stream cortando no limite: o corpo inteiro nunca é
        // alocado antes da checagem (content-length pode faltar ou mentir).
        return internos.lerCorpoLimitado(resposta, internos.TAMANHO_MAXIMO_DOWNLOAD_IMAGEM);
    }
    throw new Error('O link da imagem redireciona vezes demais.');
}

// Vídeo/áudio são caminho local por contrato. Sem esta checagem, o ffmpeg
// aceitaria URL e protocolos (http, file, concat...) vindos na string —
// SSRF/leitura arbitrária pela porta dos fundos.
function validarCaminhoLocalMidia(caminho) {
    if (typeof caminho !== 'string' || !caminho) throw new Error('Entrada deve ser caminho local do arquivo.');
    if (internos.ehCaminhoUNC(caminho) || /^[a-z][a-z0-9+.-]*:/i.test(caminho.replace(/^[a-z]:[\\/]/i, ''))) {
        throw new Error('Entrada deve ser caminho local do arquivo, não URL nem caminho de rede.');
    }
    const stat = fs.statSync(caminho);
    if (!stat.isFile()) throw new Error('O caminho informado não é um arquivo regular.');
    return caminho;
}

function lerArquivoLocal(caminho) {
    // UNC (\\servidor\share ou //servidor/share) abriria SMB para host
    // arbitrário só de checar existência — recusado antes de tocar no disco.
    if (internos.ehCaminhoUNC(caminho)) {
        throw new Error('Caminho de rede (UNC) não é aceito como imagem local.');
    }
    const stat = fs.statSync(caminho);
    if (!stat.isFile()) {
        throw new Error('O caminho informado não é um arquivo de imagem regular.');
    }
    internos.validarTamanhoEntrada(stat.size);
    return fs.readFileSync(caminho);
}

async function decodificarEntrada(input) {
    let buffer;
    if (typeof input === 'string') {
        if (input.startsWith('data:image')) {
            const base64 = input.replace(/^data:image\/\w+;base64,/, '');
            buffer = Buffer.from(base64, 'base64');
            internos.validarTamanhoEntrada(buffer.length);
        } else if (/^https?:\/\//i.test(input)) {
            buffer = await baixarImagemDeLink(input);
        } else if (!internos.ehCaminhoUNC(input) && fs.existsSync(input)) {
            buffer = lerArquivoLocal(input);
        } else if (pareceBase64Puro(input)) {
            buffer = Buffer.from(input, 'base64');
            internos.validarTamanhoEntrada(buffer.length);
        } else {
            buffer = lerArquivoLocal(input);
        }
    } else if (Buffer.isBuffer(input)) {
        internos.validarTamanhoEntrada(input.length);
        buffer = input;
    } else {
        throw new Error('Entrada inválida.');
    }
    return buffer;
}

// ==========================================
// FUNÇÕES DE TEXTO E PIPELINE LOCAL
// ==========================================
// Loaders memoizados do pipeline local (só usados com keepModelsInMemory).
let obterModeloToxicidadeCache = null;
let obterModeloTraducaoCache = null;

async function runLocalToxicityPipeline(texto) {
    let tModel = null;
    let trModel = null;
    let pipeline;
    try {
        pipeline = getTransformers().pipeline;
    } catch(e) {
        throw e; // O erro já foi impresso no getTransformers()
    }
    
    let toxicityCore;
    try {
        toxicityCore = require('@tensorflow-models/toxicity');
    } catch(e) {
        console.error('\n[Sensive18] O módulo de Toxicidade Offline não foi encontrado.\n--> COMO RESOLVER: Instale-o com o comando:\n    npm install @tensorflow-models/toxicity --save --legacy-peer-deps\n');
        throw new Error('Motor Toxicity ausente.');
    }
    
    try {
        if (currentConfig.keepModelsInMemory) {
            if (!obterModeloToxicidadeCache) {
                obterModeloToxicidadeCache = internos.memoizarLoader(
                    () => toxicityCore.load(currentConfig.perspectiveThreshold)
                );
            }
            if (!obterModeloTraducaoCache) {
                obterModeloTraducaoCache = internos.memoizarLoader(
                    () => pipeline('translation', 'Xenova/opus-mt-ROMANCE-en')
                );
            }
            tModel = await obterModeloToxicidadeCache();
            trModel = await obterModeloTraducaoCache();
        } else {
            // Lazy load - não cacheia na variável global
            tModel = await toxicityCore.load(currentConfig.perspectiveThreshold);
            trModel = await pipeline('translation', 'Xenova/opus-mt-ROMANCE-en');
        }

        const transRes = await trModel(texto);
        const textoEn = transRes[0].translation_text;

        const predictions = await tModel.classify([textoEn]);
        
        let isToxic = false;
        let reasons = [];
        for (const p of predictions) {
            if (p.results[0].match === true) {
                isToxic = true;
                reasons.push(p.label);
            }
        }
        
        return { isSafe: !isToxic, reasons, translation: textoEn };
    } finally {
        // Limpa a RAM instantaneamente se o usuário não pediu para manter
        if (!currentConfig.keepModelsInMemory) {
            if (trModel && trModel.dispose) trModel.dispose();
            tModel = null;
            trModel = null;
        }
    }
}

async function avaliarNoGooglePerspective(texto) {
    return new Promise((resolve, reject) => {
        const payload = internos.montarPayloadPerspective(texto);
        const req = https.request({
            hostname: 'commentanalyzer.googleapis.com',
            port: 443,
            path: `/v1alpha1/comments:analyze?key=${encodeURIComponent(currentConfig.perspectiveApiKey)}`,
            method: 'POST',
            // Content-Length é em BYTES: payload.length conta caracteres e
            // truncava o JSON justamente em texto acentuado (português!).
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        }, (res) => {
            const pedacos = [];
            let total = 0;
            res.on('data', (chunk) => {
                total += chunk.length;
                if (total > 1024 * 1024) {
                    req.destroy(new Error('Resposta do Perspective grande demais.'));
                    return;
                }
                pedacos.push(chunk);
            });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve(JSON.parse(Buffer.concat(pedacos).toString('utf8'))); }
                    catch (e) { reject(new Error('Parse error.')); }
                } else { reject(new Error(`Code ${res.statusCode}`)); }
            });
        });
        req.setTimeout(10000, () => req.destroy(new Error('Timeout na chamada ao Perspective.')));
        req.on('error', (e) => reject(e));
        req.write(payload);
        req.end();
    });
}

function analisarTextoOffline(texto) {
    // Busca normalizada: acento/caixa não são bypass ("cú" == "cu") e frase
    // do dicionário ("filho da puta") aparece em badWordsFound e é censurada
    // inteira — antes só palavra solta aparecia.
    const resultado = internos.analisarDicionario(texto, dictionaryList);
    return { ...resultado, source: 'offline-dictionary' };
}

async function analisarTexto(texto, options = {}) {
    options = options || {};
    if (typeof texto !== 'string') throw new Error('A entrada para análise de texto deve ser uma String.');

    // Se o Perspective estava configurado e falhou, o resultado vem de um
    // modo mais fraco: isso vai explícito no retorno (degraded/fallbackFrom),
    // para quem só lê isSafe não achar que a análise foi a completa. Importa
    // ainda mais porque o Perspective é encerrado pelo Google em 31/12/2026.
    let degradadoDoPerspective = false;
    const marcarDegradacao = (resultado) => degradadoDoPerspective
        ? { ...resultado, degraded: true, fallbackFrom: 'perspective-api' }
        : resultado;

    // Nível 1: API do Google Perspective (depreciado: serviço acaba em 31/12/2026)
    if (currentConfig.perspectiveApiKey && !options.forceOffline) {
        try {
            const googleRes = await avaliarNoGooglePerspective(texto);
            const scores = internos.extrairScoresPerspective(googleRes);
            const isSafe = scores.worstScore < currentConfig.perspectiveThreshold;

            return {
                isSafe,
                badWordsFound: isSafe ? [] : ['[toxicidade-detectada-por-contexto]'],
                censoredText: isSafe ? texto : '[MENSAGEM RETIDA PELA MODERAÇÃO DE CONTEXTO]',
                toxicityScore: scores.toxicityScore,
                severeToxicityScore: scores.severeToxicityScore,
                threatScore: scores.threatScore,
                insultScore: scores.insultScore,
                profanityScore: scores.profanityScore,
                source: 'perspective-api'
            };
        } catch (error) {
            degradadoDoPerspective = true;
            console.warn(`Sensive18 Aviso: Google Perspective falhou. Fallback acionado (resultado degradado).`);
        }
    }
    
    // Nível 2: Pipeline Tradução -> Toxicity Local (Robusto, sem internet)
    if (currentConfig.useLocalToxicity) {
        try {
            const pipelineRes = await runLocalToxicityPipeline(texto);
            if (!pipelineRes.isSafe) {
                return marcarDegradacao({
                    isSafe: false,
                    badWordsFound: ['[toxicidade-detectada-localmente: ' + pipelineRes.reasons.join(', ') + ']'],
                    censoredText: '[MENSAGEM RETIDA PELA MODERAÇÃO LOCAL DE CONTEXTO]',
                    source: 'offline-toxicity-pipeline'
                });
            }
            // Se o pipeline local considerou seguro, ainda validamos com o dicionário por garantia (Nível 3)
        } catch (error) {
            console.warn(`Sensive18 Aviso: Falha no Pipeline Offline de Tradução/Toxicity (${error.message}). Fallback final acionado.`);
        }
    }
    
    // Nível 3: Fallback Final (Dicionário regex ultrarrápido offline)
    return marcarDegradacao(analisarTextoOffline(texto));
}

// ... [restante do código (analisarTextoDeImagem, analisarAudio, imagens, video, etc) inalterado]

async function analisarTextoDeImagem(input) {
    let buffer; try { buffer = await decodificarEntrada(input); } catch(e) { throw new Error(e.message); }
    try {
        const { data: { text } } = await getTesseract().recognize(buffer, 'eng+por');
        const analiseTexto = await analisarTexto(text.trim());
        return { isSafe: analiseTexto.isSafe, badWordsFound: analiseTexto.badWordsFound, extractedText: text.trim(), censoredText: analiseTexto.censoredText, source: analiseTexto.source, ...(analiseTexto.degraded ? { degraded: true, fallbackFrom: analiseTexto.fallbackFrom } : {}) };
    } catch (error) { throw new Error(`Falha no OCR: ${error.message}`); }
}

function adicionarPalavraProibida(palavra) {
    if (typeof palavra === 'string') leoProfanity.add(palavra.trim().toLowerCase());
    else if (Array.isArray(palavra)) leoProfanity.add(palavra.map(p => p.trim().toLowerCase()));
    dictionaryList = leoProfanity.list();
}

function removerPalavraProibida(palavra) {
    if (typeof palavra === 'string') leoProfanity.remove(palavra.trim().toLowerCase());
    else if (Array.isArray(palavra)) leoProfanity.remove(palavra.map(p => p.trim().toLowerCase()));
    dictionaryList = leoProfanity.list();
}

async function converterParaWav(inputPath) {
    validarCaminhoLocalMidia(inputPath);
    const pastaTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'sensive18-audio-'));
    const tempWavPath = path.join(pastaTemp, 'audio.wav');
    try {
        await new Promise((resolve, reject) => {
            let encerrado = false;
            const comando = getFfmpeg()(inputPath);
            const temporizador = setTimeout(() => {
                if (encerrado) return;
                encerrado = true;
                try { comando.kill('SIGKILL'); } catch (e) { /* já morreu */ }
                reject(new Error('Erro FFmpeg: timeout de 120s ao converter o áudio.'));
            }, 120000);
            comando.toFormat('wav').audioChannels(1).audioFrequency(16000)
                .on('end', () => { if (!encerrado) { encerrado = true; clearTimeout(temporizador); resolve(); } })
                .on('error', (err) => { if (!encerrado) { encerrado = true; clearTimeout(temporizador); reject(new Error('Erro FFmpeg: ' + err.message)); } })
                .save(tempWavPath);
        });
        return { wavPath: tempWavPath, pastaTemp };
    } catch (erro) {
        try { fs.rmSync(pastaTemp, { recursive: true, force: true }); } catch (e) { /* limpeza nunca lança */ }
        throw erro;
    }
}

async function analisarAudio(inputPath, options = {}) {
    options = options || {};
    if (typeof inputPath !== 'string') throw new Error('Entrada deve ser path do arquivo.');
    if (options.language !== undefined && typeof options.language !== 'string') {
        throw new Error('options.language deve ser uma string (ex.: "portuguese").');
    }
    if (options.maxDurationSeconds !== undefined &&
        (typeof options.maxDurationSeconds !== 'number' || !Number.isFinite(options.maxDurationSeconds) || options.maxDurationSeconds <= 0)) {
        throw new Error('options.maxDurationSeconds deve ser um número positivo.');
    }
    const { wavPath, pastaTemp } = await converterParaWav(inputPath);
    try {
        const buffer = fs.readFileSync(wavPath);
        const WaveFile = getWaveFile();
        const wav = new WaveFile(buffer);
        wav.toBitDepth('32f'); wav.toSampleRate(16000);
        let audioData = wav.getSamples(); if (Array.isArray(audioData)) audioData = audioData[0];
        const durationSeconds = audioData.length / 16000;
        if (options.maxDurationSeconds !== undefined && durationSeconds > options.maxDurationSeconds) {
            throw new Error(`Áudio de ${Math.round(durationSeconds)}s excede options.maxDurationSeconds (${options.maxDurationSeconds}s).`);
        }
        const transcriber = await getTranscriberModel();
        // chunk/stride: áudio longo é transcrito em janelas em vez de uma
        // passada única que estoura memória/tempo. language é opt-in: sem
        // ele o Whisper detecta sozinho, como antes.
        const result = await filaWhisper(() => transcriber(audioData, {
            chunk_length_s: 30,
            stride_length_s: 5,
            ...(options.language ? { language: options.language } : {})
        }));
        const analiseTexto = await analisarTexto(result.text.trim());
        return { isSafe: analiseTexto.isSafe, transcription: result.text.trim(), durationSeconds: parseFloat(durationSeconds.toFixed(2)), badWordsFound: analiseTexto.badWordsFound, censoredText: analiseTexto.censoredText, source: analiseTexto.source, ...(analiseTexto.degraded ? { degraded: true, fallbackFrom: analiseTexto.fallbackFrom } : {}) };
    } finally {
        try { fs.rmSync(pastaTemp, { recursive: true, force: true }); } catch (e) { /* limpeza nunca mascara o resultado */ }
    }
}

async function analisarImagem(input, options = {}) {
    options = options || {};
    const threshold = options.threshold !== undefined ? options.threshold : currentConfig.threshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
        throw new Error('options.threshold deve ser um número finito entre 0 e 1.');
    }
    let buffer; try { buffer = await decodificarEntrada(input); } catch(e) { throw new Error(e.message); }
    const loadedModel = await getNsfwModel();
    let imageTensor;
    try {
        imageTensor = getTfNode().node.decodeImage(buffer, 3);
        const predictions = await filaNsfw(() => loadedModel.classify(imageTensor));
        const topCategory = predictions[0].className;
        const explicitScore = (predictions.find(p => p.className === 'Porn')?.probability || 0) + (predictions.find(p => p.className === 'Hentai')?.probability || 0);
        return { isSafe: explicitScore < threshold, explicitScore: parseFloat(explicitScore.toFixed(4)), topCategory, rawPredictions: predictions };
    } finally {
        if (imageTensor) imageTensor.dispose();
    }
}

// Extrai frames com ffmpeg e devolve os caminhos gerados. Timeout de 120s
// matando o processo: ffmpeg travado não pode pendurar a chamada para sempre.
function extrairFramesDoVideo(inputPath, quantidadeFrames, prefixo) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensive18-frames-'));
    const tempPrefix = prefixo;
    const timestamps = internos.timestampsDosFrames(quantidadeFrames);
    return new Promise((resolve, reject) => {
        let generatedFiles = [];
        let encerrado = false;
        const comando = getFfmpeg()(inputPath);
        const temporizador = setTimeout(() => {
            if (encerrado) return;
            encerrado = true;
            try { comando.kill('SIGKILL'); } catch (e) { /* processo já morreu */ }
            apagarFrames(generatedFiles);
            reject(new Error('Erro ffmpeg: timeout de 120s ao extrair frames do vídeo.'));
        }, 120000);
        comando
            .on('filenames', (f) => { generatedFiles = f.map(x => path.join(tempDir, x)); })
            .on('end', () => {
                if (encerrado) return;
                encerrado = true;
                clearTimeout(temporizador);
                resolve(generatedFiles);
            })
            .on('error', (err) => {
                if (encerrado) return;
                encerrado = true;
                clearTimeout(temporizador);
                apagarFrames(generatedFiles);
                reject(new Error(`Erro ffmpeg: ${err.message}`));
            })
            .screenshots({ timestamps, filename: `${tempPrefix}_%02d.jpg`, folder: tempDir, size: '?x480' });
    });
}

function apagarFrames(generatedFiles) {
    const pastas = new Set();
    for (const framePath of generatedFiles) {
        pastas.add(path.dirname(framePath));
        try { if (fs.existsSync(framePath)) fs.unlinkSync(framePath); } catch (e) { /* limpeza nunca lança */ }
    }
    for (const pasta of pastas) {
        if (path.basename(pasta).startsWith('sensive18-frames-')) {
            try { fs.rmSync(pasta, { recursive: true, force: true }); } catch (e) { /* idem */ }
        }
    }
}

async function analisarVideo(inputPath, options = {}) {
    options = options || {};
    validarCaminhoLocalMidia(inputPath);
    const framesToExtract = internos.validarFrames((options || {}).frames);
    const generatedFiles = await extrairFramesDoVideo(inputPath, framesToExtract, 'sensive18_vid');
    try {
        let worstAnalysis = null;
        let framesAnalisados = 0;
        for (const framePath of generatedFiles) {
            if (!fs.existsSync(framePath)) continue;
            const analise = await analisarImagem(fs.readFileSync(framePath), options);
            framesAnalisados++;
            if (!worstAnalysis || analise.explicitScore > worstAnalysis.explicitScore) worstAnalysis = analise;
            if (!analise.isSafe) break;
        }
        const cobertura = {
            framesRequested: framesToExtract,
            framesGenerated: generatedFiles.length,
            framesAnalyzed: framesAnalisados,
            partialCoverage: framesAnalisados < framesToExtract
        };
        // Fail-closed: nenhum frame analisado NÃO é "vídeo seguro" — é ausência
        // de evidência. Antes isso resolvia isSafe: true.
        if (!worstAnalysis) {
            return {
                isSafe: false, explicitScore: 0, topCategory: 'Unknown', rawPredictions: [],
                reason: 'no-frames',
                details: 'Nenhum frame pôde ser extraído/analisado; vídeo não considerado seguro.',
                ...cobertura
            };
        }
        return {
            isSafe: worstAnalysis.isSafe,
            explicitScore: worstAnalysis.explicitScore,
            topCategory: worstAnalysis.topCategory,
            rawPredictions: worstAnalysis.rawPredictions,
            details: worstAnalysis.isSafe
                ? 'Pior frame detectado entre os frames analisados.'
                : 'Primeiro frame inseguro detectado.',
            ...cobertura
        };
    } catch (error) {
        throw new Error(`Erro video: ${error.message}`);
    } finally {
        apagarFrames(generatedFiles);
    }
}

function calculateCosineSimilarity(vecA, vecB) {
    if (!vecA || !vecB) return 0;
    let dotProduct = 0, normA = 0, normB = 0;
    for (let i = 0; i < vecA.length; i++) { dotProduct += vecA[i] * vecB[i]; normA += vecA[i] * vecA[i]; normB += vecB[i] * vecB[i]; }
    if (normA === 0 || normB === 0) return 0; return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function estimarIdade(input, options = {}) {
    options = options || {};
    if (options.underAgeCheck !== undefined &&
        (typeof options.underAgeCheck !== 'number' || !Number.isFinite(options.underAgeCheck) || options.underAgeCheck < 0 || options.underAgeCheck > 150)) {
        throw new Error('options.underAgeCheck deve ser uma idade entre 0 e 150.');
    }
    const includeDescriptor = options.includeDescriptor !== false;
    let buffer; try { buffer = await decodificarEntrada(input); } catch(e) { throw new Error(e.message); }
    const loadedHuman = await getHumanModel();
    let imageTensor;
    try {
        imageTensor = getTfNode().node.decodeImage(buffer, 3);
        const result = await filaHuman(() => loadedHuman.detect(imageTensor));
        const faces = (result.face || []).map(f => {
            const rawAge = f.age || 0;
            const faceResult = { age: Math.round(rawAge), gender: f.gender, genderScore: f.genderScore, box: f.box, boxRaw: f.boxRaw };
            if (includeDescriptor) faceResult.descriptor = f.embedding || f.descriptor;
            if (options.underAgeCheck !== undefined) {
                faceResult.isUnderAge = rawAge < options.underAgeCheck;
                faceResult.underAgeProbability = parseFloat((1 / (1 + Math.exp((rawAge - options.underAgeCheck) * 0.8))).toFixed(4));
            }
            return faceResult;
        });
        return { hasFaces: faces.length > 0, faceCount: faces.length, faces };
    } finally { if (imageTensor) imageTensor.dispose(); }
}

async function estimarIdadeVideo(inputPath, options = {}) {
    options = options || {};
    validarCaminhoLocalMidia(inputPath);
    const framesToExtract = internos.validarFrames((options || {}).frames);
    const generatedFiles = await extrairFramesDoVideo(inputPath, framesToExtract, 'sensive18_vidface');
    try {
        let allFaces = []; let uniquePeople = []; let framesAnalisados = 0;
        for (const framePath of generatedFiles) {
            if (!fs.existsSync(framePath)) continue;
            // Força includeDescriptor independente do que o chamador passou: a deduplicação de
            // pessoas únicas abaixo depende do descriptor, que de qualquer forma é removido de
            // cleanFaces antes do retorno.
            const analiseFrame = await estimarIdade(fs.readFileSync(framePath), { ...options, includeDescriptor: true });
            framesAnalisados++;
            for (const face of analiseFrame.faces) {
                allFaces.push(face);
                let isNewPerson = true;
                for (const kp of uniquePeople) {
                    if (face.descriptor && kp.descriptor && calculateCosineSimilarity(face.descriptor, kp.descriptor) > 0.6) { isNewPerson = false; break; }
                }
                if (isNewPerson) uniquePeople.push(face);
            }
        }
        const cleanFaces = allFaces.map(f => { const { descriptor, ...safeFace } = f; return safeFace; });
        return {
            hasFaces: cleanFaces.length > 0,
            faceCountTotal: cleanFaces.length,
            uniquePeopleCount: uniquePeople.length,
            faces: cleanFaces,
            framesRequested: framesToExtract,
            framesGenerated: generatedFiles.length,
            framesAnalyzed: framesAnalisados,
            partialCoverage: framesAnalisados < framesToExtract
        };
    } catch (error) {
        throw new Error(`Erro video: ${error.message}`);
    } finally {
        apagarFrames(generatedFiles);
    }
}

// ==========================================
// RECONHECIMENTO FACIAL (CADASTRO E COMPARAÇÃO ESTILO TELA DE BLOQUEIO)
// ==========================================

function ehTemplateComoPrimeiroParametro(valor) {
    if (typeof valor === 'string' || Buffer.isBuffer(valor)) return false;
    return Array.isArray(valor) || (valor !== null && typeof valor === 'object');
}

function validarTemplateCadastrado(valor) {
    let vetor = null;
    if (Array.isArray(valor)) {
        vetor = valor;
    } else if (valor && typeof valor === 'object') {
        if (Array.isArray(valor.template)) vetor = valor.template;
        else if (Array.isArray(valor.descriptor)) vetor = valor.descriptor;
        if (valor.templateVersion !== undefined && valor.templateVersion !== 1) return { ok: false };
    }
    if (!Array.isArray(vetor) || vetor.length === 0 || vetor.length > 10000) return { ok: false };
    if (!vetor.every(v => typeof v === 'number' && Number.isFinite(v))) return { ok: false };
    if (vetor.every(v => v === 0)) return { ok: false }; // vetor nulo não identifica ninguém
    return { ok: true, vetor };
}

function calcularMediaDescritores(descritores) {
    const tamanho = descritores[0].length;
    const soma = new Array(tamanho).fill(0);
    for (const descritor of descritores) {
        for (let i = 0; i < tamanho; i++) soma[i] += descritor[i];
    }
    return soma.map(v => v / descritores.length);
}

function normalizarVetor(vetor) {
    let normaQuadrada = 0;
    for (const v of vetor) normaQuadrada += v * v;
    const norma = Math.sqrt(normaQuadrada);
    if (norma === 0) return vetor.slice();
    return vetor.map(v => v / norma);
}

/**
 * Porteiro interno das funções de rosto: garante que a entrada tem exatamente um rosto
 * e devolve o descriptor (o vetor de números / "impressão digital" daquele rosto). Se
 * options.requireRealPhoto for true, também reprova a imagem quando o score de "foto
 * real" do CLIP fica abaixo de options.realPhotoThreshold — a decisão é só pelo score,
 * não importa qual categoria (desenho/anime/arte digital/render 3D/imagem de IA) teve a
 * maior pontuação entre as 6. Não é exportado.
 */
async function extrairDescriptorUnico(input, options = {}) {
    const requireRealPhoto = options.requireRealPhoto === true;
    const realPhotoThreshold = options.realPhotoThreshold !== undefined ? options.realPhotoThreshold : 0.5;
    if (typeof realPhotoThreshold !== 'number' || !Number.isFinite(realPhotoThreshold) || realPhotoThreshold < 0 || realPhotoThreshold > 1) {
        throw new Error('options.realPhotoThreshold deve ser um número finito entre 0 e 1.');
    }

    const buffer = await decodificarEntrada(input);

    let imageType = null;
    let realPhotoScore = 0;

    if (requireRealPhoto) {
        let natureza;
        try {
            natureza = await verificarImagem(buffer);
        } catch (e) {
            natureza = { success: false };
        }
        if (!natureza || !natureza.success) {
            return { ok: false, faceCount: 0, reason: 'real-photo-check-failed', imageType: null, realPhotoScore: 0 };
        }
        imageType = natureza.type;
        realPhotoScore = natureza.results && natureza.results.realPhoto !== undefined ? natureza.results.realPhoto : 0;
        // Decide só pelo score de "realPhoto" contra o threshold — não exige que "realPhoto"
        // seja a categoria vencedora entre as 6 do CLIP. Fotos reais de baixa qualidade
        // (webcam, pouca luz, compressão) frequentemente perdem a "votação" para
        // aiGeneratedImage/digitalArt mesmo sendo fotos de verdade; calibre
        // realPhotoThreshold com fotos reais do seu ambiente.
        if (realPhotoScore < realPhotoThreshold) {
            return { ok: false, faceCount: 0, reason: 'not-real-photo', imageType, realPhotoScore };
        }
    }

    let analiseIdade;
    try {
        analiseIdade = await estimarIdade(buffer);
    } catch (e) {
        // Imagem que o decoder não lê (corrompida, formato não suportado,
        // pequena demais) é resultado tratado, não exceção: quem cadastra/
        // compara recebe success:false com motivo, igual aos outros casos.
        return { ok: false, faceCount: 0, reason: 'invalid-image', imageType, realPhotoScore };
    }

    if (analiseIdade.faceCount === 0) {
        return { ok: false, faceCount: 0, reason: 'no-face', imageType };
    }
    if (analiseIdade.faceCount > 1) {
        return { ok: false, faceCount: analiseIdade.faceCount, reason: 'multiple-faces', imageType };
    }

    const descritorBruto = analiseIdade.faces[0].descriptor;
    if (!descritorBruto || descritorBruto.length === 0) {
        return { ok: false, faceCount: 1, reason: 'no-descriptor', imageType };
    }

    return { ok: true, faceCount: 1, descriptor: Array.from(descritorBruto), imageType, realPhotoScore, faceBox: analiseIdade.faces[0].box, faceBoxRaw: analiseIdade.faces[0].boxRaw };
}

/**
 * Cadastra um rosto e gera o "template": a impressão digital matemática do rosto —
 * uma lista de números extraída da foto pela IA. Não é a foto (não dá para ver o rosto
 * nela) nem um hash (hash muda tudo com 1 pixel diferente e não permite medir
 * semelhança; o template permite). É o que guardar no lugar da foto para verificações
 * futuras com compararRosto.
 *
 * @param {string|Buffer|Array<string|Buffer>} input - Uma imagem (link http(s), Base64
 *        com ou sem prefixo data:image, caminho local ou Buffer) ou um array de imagens
 *        da mesma pessoa (frente, esquerda, direita...). Com várias fotos o template
 *        fica mais estável, tolerando melhor variação de luz, ângulo e aparência.
 * @param {Object} [options]
 * @param {boolean} [options.requireRealPhoto=false] - Se true, reprova desenho,
 *        anime/mangá, ilustração, arte digital, render 3D e imagem gerada por IA (usa o
 *        CLIP de verificarImagem). Desligado por padrão; ligar fortalece a verificação
 *        contra spoofing com imagens estilizadas/geradas, ao custo de mais processamento
 *        e de uma primeira chamada que baixa o modelo CLIP.
 * @param {number} [options.realPhotoThreshold=0.5] - Score mínimo de "foto real" exigido
 *        quando requireRealPhoto for true.
 * @returns {Promise<Object>} Sucesso: { success: true, template, templateVersion: 1,
 *          descriptorSize, samples }, onde template é um array de números serializável
 *          em JSON. Falha: { success: false, reason, faceCount, failedSample, imageType,
 *          realPhotoScore }.
 */
async function cadastrarRosto(input, options = {}) {
    options = options || {};
    let imagens;
    if (Array.isArray(input)) {
        for (const item of input) {
            if (typeof item !== 'string' && !Buffer.isBuffer(item)) {
                throw new Error('cadastrarRosto recebeu um array que não é uma lista de fotos: cada item deve ser um caminho, link, Base64 ou Buffer. Um array de números é um template (vetor), não fotos de cadastro.');
            }
        }
        if (input.length === 0) {
            throw new Error('cadastrarRosto recebeu um array vazio: envie ao menos uma foto.');
        }
        imagens = input;
    } else {
        imagens = [input];
    }

    const descritores = [];
    for (let i = 0; i < imagens.length; i++) {
        const extraido = await extrairDescriptorUnico(imagens[i], options);
        if (!extraido.ok) {
            return {
                success: false,
                reason: extraido.reason,
                faceCount: extraido.faceCount,
                failedSample: i,
                imageType: extraido.imageType,
                realPhotoScore: extraido.realPhotoScore
            };
        }
        descritores.push(extraido.descriptor);
    }

    const tamanho = descritores[0].length;
    for (const d of descritores) {
        if (d.length !== tamanho) return { success: false, reason: 'descriptor-size-mismatch' };
    }

    const media = calcularMediaDescritores(descritores);
    // Fotos de pessoas diferentes (ou descriptors opostos) se cancelam na
    // média e geram um template inútil que "combina" com qualquer um.
    const normaMedia = Math.sqrt(media.reduce((soma, v) => soma + v * v, 0));
    if (!Number.isFinite(normaMedia) || normaMedia < 1e-6) {
        return { success: false, reason: 'descriptor-degenerate' };
    }
    const template = normalizarVetor(media);

    return { success: true, template, templateVersion: 1, descriptorSize: template.length, samples: imagens.length };
}

/**
 * Compara a foto atual de um rosto (ex.: frame da câmera na tela de bloqueio) com uma
 * foto cadastrada ou com um template já gerado por cadastrarRosto. O template é a
 * impressão digital matemática do rosto — uma lista de números extraída da foto, não é
 * a foto nem um hash — e a comparação mede o quanto duas listas se parecem (similaridade
 * de cosseno) contra um limiar (threshold). similarity NÃO é porcentagem de certeza de
 * ser a mesma pessoa: é só a medida de semelhança; quem decide é o threshold.
 *
 * @param {string|Buffer} imagemAtual - A foto de agora (link http(s), Base64, caminho
 *        local ou Buffer). Nunca pode ser um template: por segurança, o lado "atual"
 *        da verificação tem que ser sempre uma imagem de verdade, nunca um template que
 *        poderia ter vazado e ser apresentado como prova de identidade.
 * @param {string|Buffer|Array<number>|Object} imagemOuTemplateCadastrado - A foto
 *        cadastrada (mesmos formatos de imagem) OU o template/objeto retornado por
 *        cadastrarRosto (array de números, ou objeto com `template`/`descriptor`).
 * @param {Object} [options]
 * @param {number} [options.threshold=0.65] - Similaridade mínima para considerar a
 *        mesma pessoa (0 a 1). Quanto maior, mais rígido.
 * @param {boolean} [options.requireRealPhoto=false] - Se true, reprova desenho/anime/
 *        ilustração/arte digital/render 3D/imagem de IA nos lados que forem imagem.
 *        Desligado por padrão; ligar fortalece a verificação contra spoofing com
 *        imagens estilizadas/geradas.
 * @param {number} [options.realPhotoThreshold=0.5] - Score mínimo de "foto real" exigido
 *        quando requireRealPhoto for true.
 * @returns {Promise<Object>} { isMatch, similarity, threshold, faceCount, reason,
 *          stage ('current'|'registered'), comparedWith ('image'|'template'), imageType,
 *          realPhotoScore }.
 */
async function compararRosto(imagemAtual, imagemOuTemplateCadastrado, options = {}) {
    options = options || {};
    const threshold = options.threshold !== undefined ? options.threshold : 0.65;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
        throw new Error('options.threshold deve ser um número finito entre 0 e 1.');
    }

    if (ehTemplateComoPrimeiroParametro(imagemAtual)) {
        throw new Error('O primeiro parâmetro de compararRosto (imagem atual) precisa ser uma imagem de verdade (link, Base64, caminho ou Buffer) — nunca um template cadastrado.');
    }

    let templateCadastrado;
    let comparedWith;

    if (typeof imagemOuTemplateCadastrado === 'string' || Buffer.isBuffer(imagemOuTemplateCadastrado)) {
        comparedWith = 'image';
        const registrado = await extrairDescriptorUnico(imagemOuTemplateCadastrado, options);
        if (!registrado.ok) {
            return {
                isMatch: false, similarity: 0, threshold, faceCount: registrado.faceCount,
                reason: registrado.reason, stage: 'registered', comparedWith,
                imageType: registrado.imageType, realPhotoScore: registrado.realPhotoScore
            };
        }
        templateCadastrado = registrado.descriptor;
    } else {
        comparedWith = 'template';
        const validado = validarTemplateCadastrado(imagemOuTemplateCadastrado);
        if (!validado.ok) {
            return { isMatch: false, similarity: 0, threshold, faceCount: 0, reason: 'invalid-template', stage: 'registered', comparedWith };
        }
        templateCadastrado = validado.vetor;
    }

    const atual = await extrairDescriptorUnico(imagemAtual, options);
    if (!atual.ok) {
        return {
            isMatch: false, similarity: 0, threshold, faceCount: atual.faceCount,
            reason: atual.reason, stage: 'current', comparedWith,
            imageType: atual.imageType, realPhotoScore: atual.realPhotoScore
        };
    }

    if (atual.descriptor.length !== templateCadastrado.length) {
        return { isMatch: false, similarity: 0, threshold, faceCount: 1, reason: 'descriptor-size-mismatch', stage: 'current', comparedWith };
    }

    const similarity = parseFloat(calculateCosineSimilarity(atual.descriptor, templateCadastrado).toFixed(4));
    const isMatch = similarity >= threshold;
    return {
        isMatch, similarity, threshold, faceCount: 1,
        reason: isMatch ? 'match' : 'below-threshold',
        stage: 'current', comparedWith,
        imageType: atual.imageType, realPhotoScore: atual.realPhotoScore
    };
}

/**
 * Busca, dentre uma lista de templates já cadastrados, qual(is) corresponde(m) ao rosto da
 * imagem atual (comparação 1:N) — útil para identificar "quem é essa pessoa" sem saber de
 * antemão a quem o rosto pertence (ex.: checagem de presença por biometria). Processa a
 * imagem atual uma única vez e compara o descriptor extraído contra cada template da lista,
 * usando a mesma similaridade de cosseno e as mesmas regras do compararRosto.
 *
 * @param {string|Buffer} imagemAtual - A foto de agora (mesmos formatos de compararRosto).
 * @param {Array<Array<number>|Object>} templatesCadastrados - Lista de templates. Cada item
 *        pode ser o array de números puro, ou um objeto com `template`/`descriptor` (o que
 *        cadastrarRosto devolve). Para identificar depois qual bateu, inclua um campo extra
 *        `id` no objeto (ex.: `{ id: usuarioId, template: [...] }`) — ele volta no resultado.
 *        Itens inválidos (template malformado, templateVersion incompatível, tamanho de
 *        descriptor diferente do da imagem atual) são ignorados silenciosamente.
 * @param {Object} [options]
 * @param {number} [options.threshold=0.65] - Similaridade mínima para considerar um match.
 * @param {boolean} [options.requireRealPhoto=false] - Mesma regra de compararRosto, aplicada
 *        só à imagem atual (os templates da lista já são só números, não tem imagem pra checar).
 * @param {number} [options.realPhotoThreshold=0.5] - Mesma regra de compararRosto.
 * @returns {Promise<Object>} { isMatch, bestMatch, matches, threshold, faceCount, reason,
 *          imageType, realPhotoScore }. `matches` é a lista de candidatos que bateram o
 *          threshold, ordenada da maior pra menor similaridade — cada item é
 *          { id, index, similarity }, onde `index` é a posição em templatesCadastrados e
 *          `id` só aparece se o item original tinha esse campo. `bestMatch` é `matches[0]`
 *          ou `null` se nenhum bateu.
 */
async function buscarRosto(imagemAtual, templatesCadastrados, options = {}) {
    options = options || {};
    const threshold = options.threshold !== undefined ? options.threshold : 0.65;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
        throw new Error('options.threshold deve ser um número finito entre 0 e 1.');
    }
    if (ehTemplateComoPrimeiroParametro(imagemAtual)) {
        throw new Error('O primeiro parâmetro de buscarRosto (imagem atual) precisa ser uma imagem de verdade (link, Base64, caminho ou Buffer) — nunca um template cadastrado.');
    }
    if (!Array.isArray(templatesCadastrados)) {
        throw new Error('templatesCadastrados precisa ser um array de templates.');
    }

    const atual = await extrairDescriptorUnico(imagemAtual, options);
    if (!atual.ok) {
        return {
            isMatch: false, bestMatch: null, matches: [], threshold, faceCount: atual.faceCount,
            reason: atual.reason, imageType: atual.imageType, realPhotoScore: atual.realPhotoScore,
            faceBoxRaw: atual.faceBoxRaw || null
        };
    }

    const candidatos = [];
    let segundaMelhor = null;
    for (let i = 0; i < templatesCadastrados.length; i++) {
        const item = templatesCadastrados[i];
        const validado = validarTemplateCadastrado(item);
        if (!validado.ok || validado.vetor.length !== atual.descriptor.length) continue;

        const similarity = parseFloat(calculateCosineSimilarity(atual.descriptor, validado.vetor).toFixed(4));
        if (similarity >= threshold) {
            const candidato = { index: i, similarity };
            if (item && typeof item === 'object' && !Array.isArray(item) && item.id !== undefined) candidato.id = item.id;
            candidatos.push(candidato);
        }
    }
    candidatos.sort((a, b) => b.similarity - a.similarity);
    if (candidatos.length > 1) segundaMelhor = candidatos[1].similarity;

    return {
        isMatch: candidatos.length > 0,
        bestMatch: candidatos[0] || null,
        matches: candidatos,
        // Margem entre o melhor e o segundo: margem pequena = identificação
        // ambígua, mesmo com o melhor acima do threshold. null se só um passou.
        marginToSecondBest: segundaMelhor === null ? null
            : parseFloat((candidatos[0].similarity - segundaMelhor).toFixed(4)),
        threshold,
        faceCount: 1,
        reason: candidatos.length > 0 ? 'match' : 'below-threshold',
        imageType: atual.imageType,
        realPhotoScore: atual.realPhotoScore
    };
}

const getClipModel = internos.memoizarLoader(async () => {
    const { pipeline } = getTransformers();
    return pipeline('zero-shot-image-classification', 'Xenova/clip-vit-base-patch32');
});

/**
 * Analisa a natureza visual de uma imagem.
 * @param {string|Buffer} entrada - Base64, caminho local ou Buffer.
 * @returns {Promise<Object>} Resultado da classificação.
 */
async function verifyComposeImage(entrada) {
    try {
        const buffer = await decodificarEntrada(entrada);
        const model = await getClipModel();
        // O pipeline do @xenova/transformers só aceita RawImage, string (URL/caminho) ou URL —
        // um Buffer puro cai no ramo "else" de RawImage.read() e explode com
        // "Unsupported input type: object". Precisa converter o Buffer para RawImage antes.
        const { RawImage } = getTransformers();
        const image = await RawImage.fromBlob(new Blob([buffer]));
        const labels = ["real photo", "drawing or illustration", "anime or manga", "digital art", "3D render", "AI-generated image"];

        const rawResults = await filaClip(() => model(image, labels));
        
        // Mapeia os rótulos do CLIP para chaves camelCase mais limpas
        const keyMap = {
            "real photo": "realPhoto",
            "drawing or illustration": "drawingOrIllustration",
            "anime or manga": "animeOrManga",
            "digital art": "digitalArt",
            "3D render": "threeDRender",
            "AI-generated image": "aiGeneratedImage"
        };

        const results = {};
        rawResults.forEach(r => {
            const mappedKey = keyMap[r.label] || r.label;
            results[mappedKey] = parseFloat(r.score.toFixed(4));
        });

        // Determina o tipo principal com base na maior pontuação
        const sortedEntries = Object.entries(results).sort((a, b) => b[1] - a[1]);
        const [topType, topScore] = sortedEntries[0];

        return {
            success: true,
            type: topType,
            // relativeScore: fatia do softmax entre os 6 rótulos, NÃO é
            // probabilidade calibrada de a imagem ser aquilo. confidence é
            // o mesmo número, mantido por compatibilidade.
            relativeScore: topScore,
            confidence: topScore,
            results: results,
            description: `A imagem foi classificada como ${topType} com ${(topScore * 100).toFixed(2)}% de similaridade.`
        };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

/**
 * Alternativa em português para análise visual.
 * @param {string|Buffer} entrada - Base64, caminho local ou Buffer.
 * @returns {Promise<Object>} Resultado da classificação.
 */
async function verificarImagem(entrada) {
    return await verifyComposeImage(entrada);
}
// Libera os modelos carregados (memória) e esquece os caches: a próxima
// chamada recarrega do zero. Para processo longevo que usa a lib em rajadas
// e quer devolver a RAM entre elas — ou encerrar limpo.
async function liberarModelos() {
    const loaders = [getNsfwModel, getHumanModel, getTranscriberModel, getClipModel];
    if (obterModeloToxicidadeCache) loaders.push(obterModeloToxicidadeCache);
    if (obterModeloTraducaoCache) loaders.push(obterModeloTraducaoCache);
    obterModeloToxicidadeCache = null;
    obterModeloTraducaoCache = null;
    for (const loader of loaders) {
        const promessa = loader.esquecer();
        if (!promessa) continue;
        try {
            const modelo = await promessa;
            if (modelo && typeof modelo.dispose === 'function') modelo.dispose();
        } catch (e) { /* modelo que nem carregou não precisa liberar */ }
    }
}
const disposeModels = liberarModelos;

const analisarTextoDeVideo = analisarAudio;
const analyzeImage = analisarImagem; 
const analyzeVideo = analisarVideo; 
const estimateAge = estimarIdade; 
const estimateAgeVideo = estimarIdadeVideo;
const analyzeText = analisarTexto; 
const analyzeImageText = analisarTextoDeImagem; 
const addForbiddenWord = adicionarPalavraProibida;
const removeForbiddenWord = removerPalavraProibida; 
const analyzeAudioText = analisarAudio;
const analyzeVideoText = analisarTextoDeVideo;
const enrollFace = cadastrarRosto;
const compareFace = compararRosto;
const verificarRosto = compararRosto;
const verifyFace = compararRosto;
const findFace = buscarRosto;

module.exports = {
    config, analisarImagem, analyzeImage, analisarVideo, analyzeVideo,
    estimarIdade, estimateAge, estimarIdadeVideo, estimateAgeVideo,
    analisarTexto, analyzeText, analisarTextoDeImagem, analyzeImageText,
    adicionarPalavraProibida, addForbiddenWord, removerPalavraProibida, removeForbiddenWord,
    analisarAudio, analyzeAudioText, analisarTextoDeVideo, analyzeVideoText,
    verifyComposeImage, verificarImagem,
    cadastrarRosto, enrollFace, compararRosto, compareFace, verificarRosto, verifyFace,
    buscarRosto, findFace,
    liberarModelos, disposeModels
};
