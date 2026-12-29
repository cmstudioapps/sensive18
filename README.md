# Sensive18

Um wrapper open-source extremamente simples, rápido e direto ao ponto para **detecção de conteúdo adulto (NSFW)**, nudez, **estimativa de idade facial**, **comparação/cadastro facial**, moderação de texto/áudio e OCR em imagens e vídeos, utilizando inteligência artificial diretamente no Node.js (via `@tensorflow/tfjs-node`).

O Sensive18 esconde toda a complexidade do machine learning (como gerenciamento de tensores 3D, limpeza de memória e carregamento de modelos) e expõe apenas uma API limpa.

> ⚠️ **Não detecta gore/violência.** O classificador de NSFW (seção "Moderação de Imagem/Vídeo", abaixo) é o [NSFWJS](https://github.com/infinitered/nsfwjs) e enxerga só 5 categorias: `Porn`, `Hentai`, `Sexy`, `Neutral`, `Drawing`. Sangue, violência gráfica, armas e automutilação **não são detectados por nenhuma função da lib** — não confie no Sensive18 para esse tipo de conteúdo.

> Todas as funções possuem **aliases em inglês** (`analyzeImage`, `analyzeVideo`, `estimateAge`) para facilitar times internacionais.

---

## 📦 Instalação

```bash
npm install sensive18
```

O `package.json` já traz um campo `overrides` que resolve um conflito de peer-dependency entre `@tensorflow-models/toxicity` (que pede uma versão antiga do `@tensorflow/tfjs-converter`) e o `@tensorflow/tfjs-node` v4 usado pelo resto da lib — então o `npm install` normal funciona, sem precisar de `--legacy-peer-deps`.

---

## ⚙️ Configuração

A biblioteca utiliza configurações globais para ditar a rigidez da moderação de NSFW.

```javascript
const moderador = require('sensive18');

// Configura o rigor do bloqueio (threshold).
// Varia de 0.0 (bloqueia qualquer coisa suspeita) a 1.0 (muito liberal).
// O padrão é 0.8.
moderador.config({ threshold: 0.8 });
```

Todas as opções de `config()` (valores inválidos lançam erro, não são aceitos em silêncio):

| Opção | Padrão | O que faz |
|---|---|---|
| `threshold` | `0.8` | Corte do NSFW de imagem/vídeo (0–1) |
| `perspectiveApiKey` | `null` | Chave do Google Perspective (depreciado, seção 5) |
| `perspectiveThreshold` | `0.75` | Corte de toxicidade do Perspective/pipeline local (0–1) |
| `useLocalToxicity` | `false` | Liga tradução + toxicidade local no texto |
| `keepModelsInMemory` | `false` | Mantém toxicidade/tradução carregados entre chamadas |
| `allowPrivateImageUrls` | `false` | Permite link de imagem para rede privada/interna (risco SSRF, veja avisos) |

⚠️ **O padrão `0.8` é liberal, não rígido.** `isSafe` compara `explicitScore` (que é só `Porn` + `Hentai`, a categoria `Sexy` nunca entra nessa soma) contra o `threshold`. Com o padrão, uma imagem com **70% de probabilidade de ser pornografia** (`explicitScore: 0.70`) é considerada `isSafe: true`, porque `0.70 < 0.8`. Se o seu caso de uso exige um corte mais rígido (ex: redes sociais, upload público), baixe o `threshold` — por exemplo `moderador.config({ threshold: 0.3 })` já bloqueia a partir de 30% de probabilidade combinada de `Porn`+`Hentai`. Teste com imagens reais do seu domínio antes de decidir o número.

---

## 📷 Moderação de Imagem (NSFW)

Analisa uma imagem para descobrir se ela contém conteúdo explícito, pornográfico ou sensível. Aceita inteligentemente o caminho de um arquivo (`String`), um `Buffer` nativo do Node.js, ou uma string em `Base64`.

### Exemplo de Código
```javascript
const moderador = require('sensive18');

async function validarUpload(req) {
    try {
        // Pode ser um arquivo local...
        const analise = await moderador.analisarImagem('./uploads/foto.jpg');
        
        // Pode ser um Buffer do multer...
        // const analise = await moderador.analyzeImage(req.file.buffer);

        // Pode ser Base64 vindo do front-end...
        // const analise = await moderador.analyzeImage('data:image/jpeg;base64,...');

        // Quer um corte mais rígido só nesta chamada, sem mudar o threshold global?
        // const analise = await moderador.analisarImagem('./uploads/foto.jpg', { threshold: 0.3 });

        if (!analise.isSafe) {
            console.log(`Foto bloqueada! Nível de nudez: ${analise.explicitScore}`);
        } else {
            console.log(`Foto limpa e segura.`);
        }
    } catch (err) {
        console.error('Erro na análise', err);
    }
}
```

### O que essa função retorna?
O retorno é sempre uma `Promise` que resolve para um objeto JSON exato:

```json
{
  "isSafe": false,
  "explicitScore": 0.9542,
  "topCategory": "Porn",
  "rawPredictions": [
    { "className": "Porn", "probability": 0.9542 },
    { "className": "Hentai", "probability": 0.0003 },
    { "className": "Sexy", "probability": 0.0231 },
    { "className": "Neutral", "probability": 0.0101 },
    { "className": "Drawing", "probability": 0.0123 }
  ]
}
```
- **`isSafe` (Boolean):** Seu melhor amigo. Já cruza os dados com o `threshold` que você configurou e te diz "sim ou não" direto ao ponto.
- **`explicitScore` (Number):** A soma das probabilidades das categorias pesadas (`Porn` + `Hentai`). De 0.0 a 1.0. **`Sexy` não entra nessa conta** — uma foto 100% classificada como `Sexy` tem `explicitScore` próximo de `0`.
- **`topCategory` (String):** A classe principal detectada. Pode ser `Porn`, `Hentai`, `Sexy`, `Neutral` ou `Drawing`.
- **`rawPredictions` (Array):** Os dados matemáticos puros vindos diretamente da rede neural caso queira fazer um cruzamento complexo (por exemplo, somar `Sexy` também se o seu caso de uso exigir isso).

`analisarImagem`/`analyzeImage` aceita um segundo parâmetro `options`:
- **`options.threshold` (Number, opcional):** sobrescreve o `threshold` global **só nesta chamada**. Útil quando partes diferentes do seu app precisam de rigor diferente (ex: avatar de perfil vs. post público) sem mexer na configuração global compartilhada.

---

## 🎬 Moderação de Vídeo (NSFW)

Analisa um arquivo de vídeo de forma silenciosa extraindo e escaneando "keyframes" usando o ffmpeg embutido.

### Exemplo de Código
```javascript
const moderador = require('sensive18');

async function checarVideo() {
    // Opções: { frames: X, threshold: Y }. `frames` define quantas partes do vídeo checar
    // (ex: 3 extrai no início, meio e fim). `threshold` sobrescreve o threshold global só
    // nesta chamada (mesma regra de options.threshold da moderação de imagem, acima).
    // O input para vídeos DEVE ser obrigatoriamente um caminho local (String).
    const analise = await moderador.analisarVideo('./video_usuario.mp4', { frames: 3 });
    // Alias: moderador.analyzeVideo()

    if (!analise.isSafe) {
        console.log(`Bloqueado! Encontrada categoria pesada: ${analise.topCategory}`);
    }
}
```

### O que essa função retorna?
```json
{
  "isSafe": false,
  "explicitScore": 0.8710,
  "topCategory": "Hentai",
  "rawPredictions": [ ... ],
  "details": "Primeiro frame inseguro detectado.",
  "framesRequested": 3,
  "framesGenerated": 3,
  "framesAnalyzed": 2,
  "partialCoverage": true
}
```
*Atenção: A função devolve o JSON exatamente no mesmo padrão de imagens para unificar sua lógica de backend. A varredura para no primeiro frame inseguro (os scores são dele); se todos os frames analisados forem seguros, os scores são do pior frame entre eles. `framesAnalyzed`/`partialCoverage` dizem quantos frames foram realmente analisados. **Se nenhum frame puder ser extraído/analisado, o retorno é `isSafe: false` com `reason: "no-frames"`** — ausência de evidência nunca vira "vídeo seguro". `options.frames` deve ser inteiro entre 1 e 60; outro valor lança erro.*

---

### 3. Estimativa de Idade e Rosto (Face API)

Localiza um ou mais rostos na foto e estima matematicamente a idade e o gênero prováveis. Útil como **sinal de risco adicional** em fluxos de cadastro/proteção de menores — **não é KYC**.

⚠️ **Isto não é verificação de idade/identidade (KYC).** `age` é uma estimativa visual (a mesma IA erra alguns anos para mais ou para menos, principalmente perto da puberdade) e `underAgeProbability` é uma **curva heurística**, não uma probabilidade calibrada estatisticamente contra uma base real de idades verificadas. Trate os dois como "mais um sinal para revisão humana ou regras adicionais", nunca como a prova final de que alguém é (ou não é) menor de idade. Para verificação de idade de verdade, combine com documento oficial e, quando a lei exigir, um processo de KYC apropriado.

#### Exemplo de Código
```javascript
const moderador = require('sensive18');

async function avaliarRiscoDeIdade(foto) {
    // Aceita File Path, Buffer ou Base64
    // Você pode passar a opção `underAgeCheck` com a idade alvo.
    const rosto = await moderador.estimarIdade(foto, { underAgeCheck: 18 });
    // Alias: moderador.estimateAge()

    if (!rosto.hasFaces) {
        return "Foto recusada: Nenhum rosto humano detectado na imagem.";
    }

    console.log(`Detectados ${rosto.faceCount} rosto(s).`);
    
    // Varrendo os rostos e imprimindo detalhes matemáticos
    rosto.faces.forEach((face, index) => {
        console.log(`Pessoa ${index + 1}: ${face.age} anos, gênero ${face.gender}`);
        if (face.isUnderAge) {
            console.log(`Sinal de risco de menoridade: ${(face.underAgeProbability * 100).toFixed(1)}%`);
        }
    });
}
```

#### O que essa função retorna?
```json
{
  "hasFaces": true,
  "faceCount": 1,
  "faces": [
    { 
      "age": 14, 
      "gender": "female", 
      "genderScore": 0.985, 
      "box": [120, 250, 60, 60],
      "descriptor": [0.023, -0.118, 0.047, "..."],
      "isUnderAge": true,
      "underAgeProbability": 0.9608
    }
  ]
}
```
- **`descriptor` (Array\<number\>):** a "impressão digital matemática" do rosto (mesmo conceito da seção 8). **É dado biométrico sensível** — presente em **todo** rosto detectado, com ou sem `underAgeCheck`. Não logue nem guarde esse valor sem necessidade real; se você só precisa de idade/gênero, use `{ includeDescriptor: false }` (veja abaixo) para nem receber o campo.
- **`isUnderAge` (Boolean):** Flag opcional presente se você informar o `underAgeCheck`. É um sinal de risco, não uma verificação — veja o aviso acima.
- **`underAgeProbability` (Number):** Uma curva sigmoide (logística) de 0 a 1 que mede a distância entre a idade estimada e o seu limite de verificação — **não é uma probabilidade estatística calibrada** de a pessoa ser menor, é só uma forma de suavizar o corte perto do limite para evitar falsos positivos drásticos. Ex: idade estimada 12 anos com limite 18 → curva em 99,1%. Idade estimada 17 anos (bem perto de 18) → curva cai para ~70%.
- **`options.includeDescriptor` (Boolean, padrão `true`):** passe `false` para omitir o campo `descriptor` do retorno quando você só precisa de idade/gênero e quer evitar manusear dado biométrico à toa. Não afeta `estimarIdadeVideo`, que **nunca** inclui `descriptor` no retorno (ele é usado internamente para agrupar pessoas e removido antes de devolver).

---

### 4. Estimativa de Idade em Vídeos (Face API para Vídeos)

Da mesma forma que o moderador de NSFW para vídeos, você pode mandar a biblioteca escanear o vídeo inteiro em busca de rostos. A inteligência artificial embarcada consegue, usando uma avançada função matemática de "Cosine Similarity", identificar e agrupar rostos idênticos entre os frames extraídos! Isso significa que ela retorna **quantas pessoas diferentes** apareceram durante o vídeo inteiro, ignorando clones de uma mesma pessoa em diferentes cenas.

#### Exemplo de Código
```javascript
const moderador = require('sensive18');

async function validarIdentidadesNoVideo() {
    // Opções: { frames: X }. Define a quantidade de frames a serem escaneados.
    const analise = await moderador.estimarIdadeVideo('./apresentacao.mp4', { frames: 5 });
    // Alias: moderador.estimateAgeVideo()

    if (analise.hasFaces) {
        console.log(`Detectamos ${analise.uniquePeopleCount} pessoas diferentes no vídeo!`);
        console.log(`Detalhe das idades de todas as faces rastreadas no vídeo:`, analise.faces);
    }
}
```

#### O que essa função retorna?
```json
{
  "hasFaces": true,
  "faceCountTotal": 8,
  "uniquePeopleCount": 2,
  "faces": [
    { "age": 25, "gender": "male", "genderScore": 0.985, "box": [120, 250, 60, 60] },
    { "age": 28, "gender": "female", "genderScore": 0.92, "box": [400, 100, 50, 50] }
  ]
}
```
- **`faceCountTotal` (Number):** A soma total de todos os rostos identificados varrendo todos os frames (pode conter pessoas repetidas).
- **`uniquePeopleCount` (Number):** A contagem mágica de identidades **únicas** no vídeo, obtida comparando as assinaturas faciais neurais de cada rosto.

---

### 5. Moderação de Textos e OCR em Imagens (Com Inteligência de Contexto)

O Sensive18 possui uma **arquitetura híbrida de moderação de texto**, o que significa que ele roda super rápido de forma offline, mas pode se tornar incrivelmente inteligente se você der uma chave de API para ele.

#### 1. Modo Offline Padrão (Extrema Velocidade)
Se você não configurar nada, ele rodará offline usando nossos dicionários embarcados com **mais de 4.700 palavras únicas** nativas obscenas em Inglês e Português do Brasil (2.725 do `dict_en_massive.json` + 403 do `dict_en.txt` + 1.995 do `dict_pt.txt`, com sobreposições removidas) em cerca de 1 milissegundo por chamada. Nenhum download, nenhuma dependência de internet — os três dicionários são arquivos locais que vêm junto com o pacote e são carregados juntos no `require('sensive18')`. A busca ignora acento e caixa (`cú` e `cu` são a mesma entrada) e encontra também **frases** do dicionário (ex.: `filho da puta`), que aparecem inteiras em `badWordsFound` e são censuradas inteiras em `censoredText`.

#### 2. Modo IA de Contexto Offline (Pipeline Tradução + Toxicity)
Se você quer moderar **ameaças reais e ironias**, mas seu servidor **não possui internet** ou sua empresa não permite uso de APIs externas, a Sensive18 possui um motor que roda localmente, baseado em tradução + `@tensorflow-models/toxicity`.
```javascript
moderador.config({ 
    useLocalToxicity: true, // Ativa o cérebro offline avançado
    keepModelsInMemory: false // Lança o Garbage Collector após o uso para salvar memória RAM
});
```
*Aviso:* O modo local exige processamento. Com `keepModelsInMemory: false`, a IA de texto é carregada na RAM e completamente destruída após julgar a frase (Zero RAM state no repouso). Se você tem bastante RAM e quer respostas instantâneas, mude para `true`!

⚠️ **Isto não é 100% offline na primeira vez — e o modelo de toxicidade baixa de novo a cada chamada se `keepModelsInMemory` ficar `false` (o padrão).** Veja a seção **"📡 O que baixa, o que fica em cache, e o que precisa de internet"** logo abaixo para os detalhes de cada modelo (tamanho aproximado, onde fica o cache, e um problema conhecido com o modelo de tradução atual).

#### 3. Modo IA de Contexto Online (Google Perspective) — ⚠️ DEPRECIADO
> **O Google encerra a Perspective API em 31/12/2026**, sem extensão. Este modo continua funcionando até lá, mas **não construa nada novo em cima dele**: prefira o modo offline (dicionário) ou o pipeline local de toxicidade. Quando a chamada ao Perspective falha — inclusive depois do encerramento — a lib cai para o modo offline e o retorno vem marcado com `degraded: true` e `fallbackFrom: "perspective-api"`, para você perceber que a análise foi a mais fraca e não a completa. A remoção definitiva do modo virá numa versão major.

Para a análise em tempo real com peso 0 no seu servidor, nós integramos a biblioteca nativamente com a **Perspective API** (do Google). Basta injetar a chave que o sistema prioriza ela:
```javascript
moderador.config({ 
    perspectiveApiKey: 'SUA_API_KEY_AQUI',
    perspectiveThreshold: 0.75 
});
```
⚠️ **Este modo não é offline em nenhum momento.** Com `perspectiveApiKey` configurada, **todo texto analisado é enviado para os servidores do Google** (API Perspective) a cada chamada de `analisarTexto`/`analyzeText` — não é um download único, é tráfego de rede contínuo, e o conteúdo do usuário sai do seu servidor. Avalie se isso é aceitável para o seu caso de uso (dados pessoais, LGPD, etc.) antes de configurar a chave. Se a chamada ao Google falhar (sem internet, rate limit, erro), a lib cai automaticamente para o modo offline (item 2 ou item 1) e marca o retorno com `degraded: true`/`fallbackFrom: "perspective-api"` — note que isso é só um fallback para falhas, não impede o envio nas chamadas que tiveram sucesso. O texto é enviado com `doNotStore: true` (o Google não deve armazenar o comentário).

#### 📡 O que baixa, o que fica em cache, e o que precisa de internet

A Sensive18 mistura modelos que **vêm nas dependências instaladas** (zero download, funcionam offline desde o `npm install`) com modelos que **baixam sob demanda na primeira vez que a função correspondente é chamada**. É importante saber qual é qual antes de rodar em produção sem internet:

| Recurso | Função(ões) | Baixa algo? | Tamanho aprox. | Onde fica o cache |
|---|---|---|---|---|
| NSFW (imagem/vídeo) | `analisarImagem`, `analisarVideo` | **Não.** Modelo MobileNetV2 do NSFWJS já vem dentro do pacote `nsfwjs`. | — | `node_modules/nsfwjs` (instalado via npm, não baixado em runtime) |
| Rosto/idade/reconhecimento facial | `estimarIdade`, `estimarIdadeVideo`, `cadastrarRosto`, `compararRosto`, `buscarRosto` | **Não.** Modelos do `@vladmandic/human` já vêm dentro do pacote. | — | `node_modules/@vladmandic/human/models` |
| Transcrição de áudio | `analisarAudio` (e os aliases `analyzeAudioText`/`analyzeVideoText`) | **Sim**, na 1ª chamada. Baixa o Whisper-tiny do Hugging Face. | ~75MB | `node_modules/@xenova/transformers/.cache/` |
| Natureza da imagem (CLIP) | `verificarImagem`/`verifyComposeImage`, e internamente `compararRosto`/`cadastrarRosto` (checagem "foto real") | **Sim**, na 1ª chamada de qualquer uma dessas funções — elas compartilham o mesmo modelo CLIP. | ~150MB (variante quantizada, que é a usada por padrão) | `node_modules/@xenova/transformers/.cache/` |
| Tradutor (`useLocalToxicity`) | `analisarTexto`/`analyzeText` com `useLocalToxicity: true` | **Sim**, na 1ª chamada. Baixa o modelo `Xenova/opus-mt-ROMANCE-en` (tradução multi-idiomas românicos → inglês, cobre `pt`/`pt_BR`) do Hugging Face. | ~115MB (variante quantizada, usada por padrão) | `node_modules/@xenova/transformers/.cache/` |
| Toxicidade (`useLocalToxicity`) | `analisarTexto`/`analyzeText` com `useLocalToxicity: true` | **Sim — e não só na 1ª vez.** Baixa de `tfhub.dev` e `storage.googleapis.com` (não é Hugging Face, não usa o mesmo cache). | Poucos MB | **Nenhum.** Esta lib não persiste esse modelo em disco; com `keepModelsInMemory: false` (o padrão) ele é rebaixado da rede **a cada chamada** de `analisarTexto`. Use `keepModelsInMemory: true` se quiser evitar isso (o custo é manter o modelo na RAM entre chamadas). |
| Perspective API | `analisarTexto`/`analyzeText` com `perspectiveApiKey` configurada | Não baixa modelo, mas **envia o texto do usuário para o Google a cada chamada** (ver aviso acima). | — | — (não roda local) |

Resumindo: **a primeira chamada de Whisper, CLIP ou do tradutor local precisa de internet** (as seguintes já usam o cache em disco e funcionam offline); **o modo de toxicidade local precisa de internet em toda chamada**, a menos que você ligue `keepModelsInMemory: true`; e **o Perspective precisa de internet sempre**, por design (é uma API externa).

#### Exemplo de Código (Chat e Textos)
*(Nota: A partir da versão 1.5, a função analisarTexto passa a ser assíncrona)*
```javascript
async function moderarChat(mensagemUsuario) {
    // Sem API Key roda offline. Se a chave estiver configurada e a chamada
    // falhar, cai pro offline com degraded: true no retorno (não é silencioso).
    const analise = await moderador.analisarTexto(mensagemUsuario);
    // Alias: moderador.analyzeText()

    if (!analise.isSafe) {
        console.log(`Mensagem bloqueada! Fonte da decisão: ${analise.source}`);
        return analise.censoredText;
    }
    return mensagemUsuario;
}
```

#### O que essa função retorna no Modo Google?
```json
{
  "isSafe": false,
  "badWordsFound": ["[toxicidade-detectada-por-contexto]"],
  "censoredText": "[MENSAGEM RETIDA PELA MODERAÇÃO DE CONTEXTO]",
  "toxicityScore": 0.89,
  "severeToxicityScore": 0.71,
  "threatScore": 0.95,
  "insultScore": 0.82,
  "profanityScore": 0.12,
  "source": "perspective-api"
}
```

#### Extração de Texto em Imagens (Memes/Prints)
Se o usuário enviar um meme contendo xingamentos, a biblioteca conta com OCR integrado para ler e enviar para moderação!
```javascript
async function checarMeme(fotoUpload) {
    const analise = await moderador.analisarTextoDeImagem(fotoUpload);
    // Alias: moderador.analyzeImageText()

    if (!analise.isSafe) {
        console.log(`O que a IA conseguiu ler da imagem: "${analise.extractedText}"`);
    }
}
```

#### Funções Dinâmicas (Controle Total Offline)
Caso você use o modo offline (ou o fallback seja ativado), você pode inserir regras em tempo real:
```javascript
moderador.adicionarPalavraProibida('bananada');
moderador.removerPalavraProibida('bobão');
```

---

### 6. Transcrição e Moderação de Áudio e Vídeo (Whisper AI Offline)

A Sensive18 também é capaz de **"ouvir"** arquivos de vídeo ou áudio e julgar se as pessoas estão xingando, fazendo ameaças (com o Google Perspective habilitado) ou falando obscenidades! 

Isso é feito embutindo uma versão super otimizada do modelo **Whisper (da OpenAI)** rodando 100% de forma local no seu servidor, sem APIs pagas!

*(Aviso: Na primeira vez que a função rodar, ela baixará automaticamente os pesos do modelo local `whisper-tiny` de aprox. 75MB, vindos do Hugging Face. Essa primeira chamada precisa de internet; o modelo fica em cache em `node_modules/@xenova/transformers/.cache/` e as chamadas seguintes rodam offline. Veja a tabela completa na seção 5.)*

#### Exemplo de Código (Speech-to-Text em Moderação)
```javascript
async function analisarVozDoVideo(arquivoPath) {
    // A inteligência extrairá o áudio do vídeo/áudio com FFmpeg e passará pro Whisper
    const analiseVoz = await moderador.analisarAudio('./podcast.mp4');
    // Alias: moderador.analyzeAudioText() ou moderador.analyzeVideoText()

    if (!analiseVoz.isSafe) {
        console.log(`Palavrões falados no áudio: ${analiseVoz.badWordsFound.join(', ')}`);
    }
    
    // Você também pode usar a biblioteca puramente como um Transcritor!
    console.log(`Texto extraído pela IA: "${analiseVoz.transcription}"`);
}
```

#### O que essa função retorna?
O retorno cruza perfeitamente com a Moderação de Texto.
```json
{
  "isSafe": false,
  "transcription": "Seu otário, eu vou acabar com você!",
  "badWordsFound": ["otário"],
  "censoredText": "Seu ******, eu vou acabar com você!",
  "source": "offline-dictionary",
  "durationSeconds": 4.25
}
```

Opções de `analisarAudio(caminho, options)`: `language` (ex.: `"portuguese"` — sem ele o Whisper detecta o idioma sozinho) e `maxDurationSeconds` (recusa áudio mais longo que o limite, antes de transcrever). Áudio longo é transcrito em janelas de 30s automaticamente. O caminho precisa ser arquivo local — URL não é aceita.

---

### 7. Classificação e Natureza Visual de Imagens (CLIP AI Offline)

A Sensive18 possui um recurso avançado para identificar a natureza visual de imagens utilizando IA local (modelo CLIP). Ele classifica se a imagem é uma fotografia real, desenho, anime, arte digital, render 3D ou se há indícios de ter sido gerada por inteligência artificial.

*Aviso: a primeira chamada a `verificarImagem`/`verifyComposeImage` (ou a primeira comparação/cadastro facial da seção 8, que usa esse mesmo modelo por baixo dos panos) baixa o modelo CLIP (~150MB) do Hugging Face e precisa de internet; depois disso ele fica em cache local (`node_modules/@xenova/transformers/.cache/`) e roda offline. Veja a tabela completa na seção 5.*

#### Exemplo de Código
```javascript
const moderador = require('sensive18');

async function checarNaturezaDaImagem(fotoPath) {
    // Aceita File Path, Buffer ou Base64
    const analise = await moderador.verificarImagem(fotoPath);
    // Alias em inglês: moderador.verifyComposeImage(fotoPath);

    if (analise.success) {
        console.log(`Tipo principal detectado: ${analise.type}`);
        console.log(`Confiança: ${analise.confidence}`);
        console.log(`Scores detalhados:`, analise.results);
    }
}
```

#### O que essa função retorna?
```json
{
  "success": true,
  "type": "realPhoto",
  "relativeScore": 0.8942,
  "confidence": 0.8942,
  "results": {
    "realPhoto": 0.8942,
    "drawingOrIllustration": 0.0512,
    "digitalArt": 0.0301,
    "threeDRender": 0.0120,
    "animeOrManga": 0.0015,
    "aiGeneratedImage": 0.0110
  },
  "description": "A imagem foi classificada como realPhoto com 89.42% de similaridade."
}
```

`relativeScore` (e `confidence`, o mesmo número mantido por compatibilidade) é a fatia do softmax entre os 6 rótulos — **não** é probabilidade calibrada de a imagem ser aquilo. Use para comparar rótulos entre si, não como certeza.

---

### 8. Comparação e Cadastro Facial (Estilo Tela de Bloqueio)

#### O que é um "template" de rosto?

Antes de qualquer código, um conceito: quando a Sensive18 olha para uma foto de rosto, ela não guarda a foto em si — ela extrai um **template**, que é a "impressão digital matemática" daquele rosto. Na prática, é só uma lista de números que a IA calcula a partir da foto, algo como:

```
[0.023, -0.118, 0.047, 0.291, ...]
```

Esses números são características abstratas que a rede neural aprendeu a medir — não são coisas legíveis tipo "distância entre os olhos" —, mas o comportamento deles é o que importa:

- Fotos da **mesma pessoa**, mesmo com luz, ângulo, óculos ou barba diferentes, geram listas **parecidas**.
- Fotos de **pessoas diferentes** geram listas **bem diferentes**.
- Verificar se é a mesma pessoa é só medir o quanto duas listas se parecem (uma conta chamada similaridade de cosseno) e comparar essa semelhança com um limiar (`threshold`).

É exatamente o que o seu celular guarda quando você cadastra seu rosto para desbloqueio: não a sua foto, e sim esse template.

| | Foto | Template | Hash |
|---|---|---|---|
| Mostra o rosto? | Sim | Não | Não |
| Tamanho | Grande (KBs/MBs) | Pequeno (um array de números) | Pequeno |
| Duas fotos da mesma pessoa | — | Geram listas **parecidas** | Mudam **completamente** com 1 pixel diferente |
| Permite medir semelhança? | — | **Sim** (similaridade de cosseno) | **Não** — hash é tudo ou nada |

⚠️ **`similarity` não é uma porcentagem de certeza de ser a mesma pessoa.** Um valor `0.8` não significa "80% de certeza" — é só uma medida de semelhança entre dois vetores. Quem decide se é a mesma pessoa é o `threshold` que você configura.

#### Uso direto: imagem contra imagem

```javascript
const moderador = require('sensive18');

async function desbloquear(fotoAtual, fotoCadastrada) {
    // Cada lado aceita link http(s), Base64 (com ou sem prefixo data:image), caminho local ou Buffer.
    const resultado = await moderador.compararRosto(fotoAtual, fotoCadastrada);
    // Aliases: compareFace, verificarRosto, verifyFace

    if (resultado.isMatch) {
        console.log(`Rosto reconhecido! Similaridade: ${resultado.similarity}`);
    } else {
        console.log(`Rosto não reconhecido. Motivo: ${resultado.reason}`);
    }
}
```

#### Uso recomendado para produção: cadastro + template

Comparar imagem com imagem funciona, mas em produção o jeito certo é **cadastrar uma vez e guardar só o template**, não a foto. Duas vantagens diretas: você não precisa guardar a foto da pessoa (só um array de números) e cada verificação processa **uma imagem só** (a atual), em vez de reprocessar a foto antiga toda vez.

```javascript
const moderador = require('sensive18');

// 1. CADASTRO — uma vez, ao criar a conta ou ativar o desbloqueio facial.
// Pode receber uma foto só, ou um array de fotos da mesma pessoa (frente, esquerda, direita...)
// para um template mais estável.
const cadastro = await moderador.cadastrarRosto(['./rosto_frente.jpg', './rosto_lado.jpg']);
// Alias: enrollFace

if (!cadastro.success) {
    throw new Error(`Não foi possível cadastrar o rosto: ${cadastro.reason}`);
}

// 2. ARMAZENAMENTO — guarde só o template (array de números), nunca a foto.
// Em produção, guarde isto CRIPTOGRAFADO no banco, associado ao usuário.
await banco.salvarTemplateFacial(usuarioId, JSON.stringify(cadastro.template));
// cadastro.templateVersion também vale guardar: se o modelo mudar numa versão futura
// da lib e os descriptors ficarem incompatíveis, é esse campo que avisa — nesse caso o
// certo é pedir recadastro, nunca comparar template antigo com descriptor novo.

// 3. VERIFICAÇÃO — na tela de bloqueio, cada vez que o usuário tentar entrar.
const templateSalvo = JSON.parse(await banco.buscarTemplateFacial(usuarioId));
const verificacao = await moderador.compararRosto(fotoDaCameraAgora, templateSalvo);

if (verificacao.isMatch) {
    liberarAcesso();
}

// 4. REVOGAÇÃO — apagar o template do banco revoga o cadastro.
// Não existe "trocar a senha" de um rosto: se um template vazar, o certo é apagar,
// pedir recadastro e tratar aquele template vazado como comprometido para sempre.
await banco.apagarTemplateFacial(usuarioId);
```

`compararRosto` aceita tanto o array `template` quanto o objeto inteiro que `cadastrarRosto` devolveu (`{ template, templateVersion, ... }`) — os dois funcionam.

#### Exemplo de tela de bloqueio com PIN de reserva

```javascript
async function tentarDesbloqueio(fotoDaCamera, templateSalvo) {
    const resultado = await moderador.compararRosto(fotoDaCamera, templateSalvo);
    if (resultado.isMatch) return liberarAcesso();
    return pedirPinDeReserva(); // nunca deixe o rosto ser a única porta de entrada
}
```

#### Regra "só foto real" (anti-desenho/anime)

⚠️ **Desligada por padrão.** Por padrão, `compararRosto`/`cadastrarRosto` **não** checam se a imagem é uma foto real — um desenho, anime/mangá, ilustração, arte digital, render 3D ou imagem gerada por IA a partir do rosto de alguém pode gerar um descriptor parecido o bastante pra cadastrar ou desbloquear, já que essa camada de proteção não roda a menos que você ligue.

Para ativar essa proteção extra, passe `requireRealPhoto: true`:

```javascript
// Liga a checagem de "foto real" (fortalece a verificação contra desenho/anime/IA).
await moderador.compararRosto(fotoAtual, templateSalvo, { requireRealPhoto: true });

// Com a checagem ligada, dá pra ajustar o rigor dela também (padrão 0.5).
await moderador.compararRosto(fotoAtual, templateSalvo, { requireRealPhoto: true, realPhotoThreshold: 0.6 });
```

Quando ligada, essa checagem usa o próprio classificador CLIP da lib (`verificarImagem`, seção 7) por baixo dos panos — não é um segundo motor. O CLIP dá um score de 0 a 1 para `realPhoto` dentre 6 categorias concorrentes (`drawingOrIllustration`, `animeOrManga`, `digitalArt`, `threeDRender`, `aiGeneratedImage`); a aprovação depende **só** desse score contra o `realPhotoThreshold` — **não importa se `realPhoto` foi ou não a categoria de maior pontuação entre as 6.** Quando reprova, o resultado vem com `reason: 'not-real-photo'`, `imageType` (a categoria que teve a maior pontuação, só informativo) e `realPhotoScore` (o número que realmente decidiu).

Avisos práticos:
- Se você lida com verificação de identidade/desbloqueio de conta de verdade, **recomendamos ligar `requireRealPhoto: true`** — o padrão vem desligado para não forçar todo mundo a baixar o modelo CLIP (~150MB, seção 5) e pagar o custo de processamento extra só por usar comparação facial básica.
- A primeira verificação com `requireRealPhoto: true` baixa o modelo CLIP (a mesma dependência da seção 7).
- **Calibre `realPhotoThreshold` com fotos reais do seu ambiente antes de confiar nisso.** Fotos de webcam com pouca luz/compressão costumam tirar score baixo de `realPhoto` no CLIP (às vezes `0.1`–`0.25`, mesmo sendo foto de verdade), enquanto `imageType` aparece como `aiGeneratedImage`/`digitalArt` — isso é uma limitação conhecida do CLIP nessa tarefa, não um defeito da lib. Um `realPhotoThreshold` baixo o bastante pra deixar fotos reais passarem também deixa mais fácil um desenho/imagem de IA passar — não existe valor universal "certo", teste com as fotos reais do seu caso de uso.
- Com a checagem ligada, se ela falhar por algum motivo interno (modelo não baixou, sem internet na primeira vez, imagem corrompida), a lib **reprova** a imagem (`reason: 'real-photo-check-failed'`) em vez de aprovar — falha fechada, nunca aberta.

#### Formato de retorno de `cadastrarRosto`

```json
{
  "success": true,
  "template": [0.023, -0.118, 0.047, "..."],
  "templateVersion": 1,
  "descriptorSize": 512,
  "samples": 2
}
```
Em falha: `{ "success": false, "reason": "...", "faceCount": 0, "failedSample": 0, "imageType": "...", "realPhotoScore": 0 }`, onde `failedSample` é o índice (começando em `0`) da imagem do array que falhou.

#### Formato de retorno de `compararRosto`

```json
{
  "isMatch": true,
  "similarity": 0.8123,
  "threshold": 0.65,
  "faceCount": 1,
  "reason": "match",
  "stage": "current",
  "comparedWith": "template",
  "imageType": "realPhoto",
  "realPhotoScore": 0.94
}
```

- **`threshold`:** similaridade mínima para considerar a mesma pessoa. Padrão **0.65** (mais rígido que o corte de agrupamento em vídeo da seção 4, porque aqui um falso positivo significa alguém entrando na conta de outra pessoa). Quanto maior, mais rígido — calibre com fotos reais da pessoa e de outras pessoas.
- **`comparedWith`:** `'image'` ou `'template'`, indicando contra o que a comparação foi feita.
- **`stage`:** em qual lado deu o problema — `'current'` (a foto de agora) ou `'registered'` (a foto/template cadastrado). No sucesso, vem `'current'`.
- **`imageType`** e **`realPhotoScore`:** o tipo detectado e o score de "foto real" da imagem do lado que falhou (ou da foto atual, no sucesso). Ficam `null`/`0` quando a checagem de "foto real" está desligada — que é o padrão; veja `requireRealPhoto` na seção 8.
- **`reason`** possíveis:

| `reason` | Significado |
|---|---|
| `match` | Mesma pessoa (similaridade ≥ threshold). |
| `below-threshold` | Rostos diferentes, ou pessoa não reconhecida com confiança suficiente. |
| `no-face` | Nenhum rosto detectado na imagem. |
| `multiple-faces` | Mais de um rosto na imagem — a lib nunca escolhe um rosto entre vários. |
| `no-descriptor` | Rosto detectado, mas sem descriptor válido extraído. |
| `not-real-photo` | Só aparece com `requireRealPhoto: true`. O score de "foto real" do CLIP ficou abaixo do `realPhotoThreshold` (independente de qual categoria — `drawingOrIllustration`, `animeOrManga`, `digitalArt`, `threeDRender`, `aiGeneratedImage` — teve a maior pontuação). |
| `real-photo-check-failed` | A checagem de natureza da imagem falhou internamente — reprovado por segurança. |
| `invalid-template` | O template cadastrado é inválido (não é um array de números, ou tem `templateVersion` incompatível). |
| `descriptor-size-mismatch` | Os dois descriptors têm tamanhos diferentes (geralmente indica templates de versões/modelos incompatíveis). |

Os mesmos `reason`s de falha (exceto `invalid-template`, `below-threshold` e `match`) também aparecem em `cadastrarRosto`.

#### Busca 1:N — "quem é essa pessoa?" (`buscarRosto`)

`compararRosto` é 1:1: você já sabe contra qual template comparar. Pra identificar uma pessoa **dentre vários templates cadastrados**, sem saber de antemão a quem o rosto pertence (ex.: checagem de presença por biometria), use `buscarRosto`:

```javascript
const moderador = require('sensive18');

async function baterPonto(fotoDaCamera) {
    // Cada item pode ser só o template (array de números), ou um objeto com um `id` seu
    // pra identificar depois quem bateu — o id só é devolvido se você mandar ele.
    const cadastrados = [
        { id: 'func-001', template: templateFuncionario1 },
        { id: 'func-002', template: templateFuncionario2 },
        // ...
    ];

    const resultado = await moderador.buscarRosto(fotoDaCamera, cadastrados);
    // Alias: findFace

    if (!resultado.isMatch) {
        return 'Ninguém reconhecido entre os cadastrados.';
    }
    return `Reconhecido: ${resultado.bestMatch.id} (similaridade ${resultado.bestMatch.similarity})`;
}
```

`buscarRosto` extrai o descriptor da imagem atual **uma única vez** e compara contra todos os templates da lista — não reprocessa a imagem a cada comparação, e você não precisa reimplementar a matemática de similaridade.

##### O que essa função retorna?

```json
{
  "isMatch": true,
  "bestMatch": { "index": 1, "similarity": 0.8912, "id": "func-002" },
  "matches": [
    { "index": 1, "similarity": 0.8912, "id": "func-002" }
  ],
  "threshold": 0.65,
  "faceCount": 1,
  "reason": "match",
  "imageType": null,
  "realPhotoScore": 0
}
```

- **`matches` (Array):** todos os candidatos da lista que bateram o `threshold`, ordenados do mais parecido pro menos parecido. Pode ter mais de um item — na prática, dois templates diferentes raramente cruzam o mesmo threshold alto com a mesma foto, mas se acontecer, trate como ambíguo (ex.: pedir confirmação manual) em vez de confiar cegamente no primeiro.
- **`bestMatch`:** `matches[0]`, ou `null` se ninguém bateu.
- **`marginToSecondBest`:** diferença de similaridade entre o melhor e o segundo colocado (`null` se só um passou do threshold). Margem pequena = identificação ambígua, mesmo com o melhor acima do threshold — considere pedir confirmação (PIN/senha) nesses casos.
- **`index`:** a posição do item dentro do array `templatesCadastrados` que você passou.
- **`id`:** só aparece se o item original na sua lista era um objeto com campo `id` (ex.: `{ id: 'func-002', template: [...] }`). Se você passou só o array de números puro, não tem `id` no retorno — use o `index` nesse caso.
- Itens da lista com template inválido, ou com descriptor de tamanho diferente do extraído da imagem atual, são **ignorados silenciosamente** (não quebram a busca nem entram em `matches`).
- **`options`:** aceita `threshold` (padrão `0.65`, igual `compararRosto`), e `requireRealPhoto`/`realPhotoThreshold` (mesmas regras de `compararRosto`, aplicadas só na imagem atual — os templates da lista já são só números, não tem imagem pra checar natureza).
- Em falha na imagem atual (nenhum rosto, mais de um rosto, falha na checagem de foto real etc.), `reason`/`faceCount`/`imageType`/`realPhotoScore` seguem os mesmos valores de `compararRosto`, e `matches` vem vazio.

##### Como saber a quem pertence o template que bateu: `id` vs `index`

`buscarRosto` devolve **qual posição da lista** bateu — não devolve automaticamente "quem é a pessoa", porque a lib não sabe nada sobre o seu banco de dados. Tem duas formas de ligar o resultado de volta à pessoa certa:

**Opção 1 — passando `id` (recomendado):** envolva cada template num objeto com um identificador seu (o ID do usuário no seu banco, por exemplo). A função devolve esse mesmo `id` de volta, então você nem precisa pensar em posição:

```javascript
// Veio do seu banco, ex: SELECT id, template FROM usuarios
const cadastrados = [
    { id: 'func-001', template: templateDoJoao },
    { id: 'func-002', template: templateDaMaria },
    { id: 'func-003', template: templateDoPedro },
];

const resultado = await moderador.buscarRosto(fotoDaCamera, cadastrados);

if (resultado.isMatch) {
    console.log('Reconhecido:', resultado.bestMatch.id); // ex: 'func-002' -> Maria
}
```

**Opção 2 — sem `id`, usando `index`:** se você passar só os arrays de números crus (sem envolver em `{ id, template }`), não existe `id` pra devolver — use o `index` (a posição, começando em `0`, dentro do array que você mandou) pra saber qual item bateu:

```javascript
const templates = [templateDoJoao, templateDaMaria, templateDoPedro];
// templates[0] = João, templates[1] = Maria, templates[2] = Pedro

const resultado = await moderador.buscarRosto(fotoDaCamera, templates);

if (resultado.isMatch) {
    const posicao = resultado.bestMatch.index; // ex: 1
    console.log('Era o item', posicao, '-> neste caso, a Maria');
}
```

⚠️ Com a Opção 2, **você precisa manter sua própria lista paralela** (nomes, IDs do banco etc.) na mesma ordem em que montou `templates` — se essa ordem mudar entre o momento em que você monta a lista e o momento em que lê o `index` do resultado, a resposta vai apontar pra pessoa errada. É por isso que a Opção 1 (`id`) é a forma recomendada: o identificador viaja junto com o template, não depende de manter duas listas sincronizadas.

⚠️ Pra muitos templates cadastrados (centenas/milhares), `buscarRosto` compara um por um em memória — não é uma busca vetorial otimizada. Para esse volume, considere um banco com suporte a busca por similaridade de vetores.

#### ⚠️ Avisos obrigatórios

- **Isto não é prova de vida.** Mesmo com `requireRealPhoto: true` ligado, a checagem de natureza reprova desenho e anime, mas uma **foto real de uma foto impressa ou de uma tela continua sendo "foto real"** para o classificador e pode enganar a verificação. Isto não é equivalente ao face unlock de um celular moderno, que usa sensores de profundidade. **Sem `requireRealPhoto: true` (o padrão), nem desenho/anime/IA são barrados** — veja a seção 8.
- **Nunca use isto como única barreira** de uma conta sensível. Combine sempre com PIN/senha de reserva e limite de tentativas — essa parte é responsabilidade do app que usa a lib.
- **Foto cadastrada e `template` são dado biométrico sensível** (sujeito à LGPD): guarde o template criptografado, com consentimento da pessoa, e ofereça uma forma de apagar/revogar o cadastro. O template não é um hash e não dá para "hashear como senha" — a comparação é aproximada, não exata.
- **SSRF ao passar link:** baixar uma URL arbitrária a partir do seu servidor é um risco de SSRF (acesso a endereços internos da sua rede). A lib protege o download: só http/https, timeout de 10s, limite real de 10MB lido em stream, `content-type` de imagem, **endereço privado/loopback/link-local/metadata recusado por padrão** (inclusive destino de redirect, revalidado a cada salto) e caminho de rede UNC recusado como "arquivo local". Se o seu servidor busca imagens da própria rede de propósito, ligue `config({ allowPrivateImageUrls: true })` sabendo do risco. Resíduo conhecido: um domínio público que *resolve* para IP privado (DNS rebinding) não é detectado, porque a lib não fixa o IP na conexão — decidir quais domínios são confiáveis continua sendo responsabilidade do seu app. E atenção: a mesma string de entrada também aceita **caminho local e Base64** por desenho — nunca passe texto cru de usuário esperando que seja "só URL", porque um caminho como `/etc/...` seria lido como arquivo local (com teto de 25MB e só arquivo regular). Valide o formato no seu app antes.

---

1. **Anti Memory-Leaks (Vazamento de Memória):** Diferente de implementações ingênuas de IA no Node.js, a biblioteca limpa religiosamente os tensores decodificados do C++ (`imageTensor.dispose()`) após cada processamento.
2. **Processamento local:** NSFW, estimativa de idade e reconhecimento facial rodam com modelos que vêm nas **dependências instaladas** (zero download na primeira chamada). Whisper, CLIP e o tradutor local baixam seus pesos uma vez (na primeira chamada de cada recurso) e depois rodam offline a partir do cache em disco. Em nenhum desses casos a Sensive18 envia arquivos de áudio/imagem dos seus usuários para fora. **Exceções:** o modo de toxicidade local rebaixa seu modelo a cada chamada (a menos que você use `keepModelsInMemory: true`), e o modo Perspective API envia o texto analisado para o Google a cada chamada, por design. Veja a tabela completa na seção 5.
3. **FFMPEG Inteligente e Estático:** A análise de vídeos e áudios não falha caso o servidor do usuário não tenha ffmpeg instalado no Ubuntu/Windows. A Sensive18 embala seu próprio executável (`ffmpeg-static`), garantindo extração de WAV em segundos.

---

### 9. Liberar memória dos modelos

Os modelos (NSFW, rosto, Whisper, CLIP, toxicidade/tradução) carregam na primeira chamada e ficam em memória. Para devolver essa RAM entre rajadas de uso — ou encerrar o processo limpo — chame:

```javascript
await moderador.liberarModelos(); // alias: disposeModels()
```

A próxima chamada recarrega o modelo do zero. Chamadas simultâneas ao mesmo modelo são enfileiradas automaticamente (inferência serial por modelo), então você pode disparar análises em paralelo sem disputar a mesma instância.

---

## ⚠️ Electron e módulos nativos (tfjs-node)

`@tensorflow/tfjs-node` (usado por NSFW e por rosto/idade/reconhecimento facial via `@vladmandic/human`) é um binário nativo (`.node`) atrelado à ABI do Node em que foi instalado. Um app Electron empacotado roda sua própria versão de Node, com ABI diferente — sem rebuild específico (`@electron/rebuild`), esse binário tende a não carregar.

**O que já está resolvido:** `require('sensive18')` não carrega mais esse binário automaticamente — ele só é exigido na primeira vez que uma função de NSFW ou de rosto/idade é realmente chamada. Isso significa que um app Electron que só usa moderação de texto, OCR, Whisper ou CLIP (`analisarTexto`, `analisarTextoDeImagem`, `analisarAudio`, `verificarImagem`) pode importar a lib **sem precisar de `tfjs-node` funcionando** — essas funções não dependem dele.

**O que ainda não está resolvido:** `analisarImagem`/`analisarVideo` (NSFW) e `estimarIdade`/`cadastrarRosto`/`compararRosto`/`buscarRosto`/`estimarIdadeVideo` (rosto/idade) continuam exigindo `tfjs-node` funcionando de verdade — não existe (ainda) um backend alternativo sem binário nativo pra essas funções. Investigamos um backend WASM (`@tensorflow/tfjs` + `@tensorflow/tfjs-backend-wasm`, sem binário nativo) e esbarramos num limite do próprio ecossistema: a build do `@vladmandic/human` compatível com WASM carrega os arquivos de modelo via `fetch()`, e o `fetch()` nativo do Node não suporta URLs `file://` — ler modelo do disco local é uma funcionalidade exclusiva do `@tensorflow/tfjs-node`, o pacote genérico `@tensorflow/tfjs` não tem isso embutido. Resolver isso de vez exigiria implementar um carregador de modelo customizado (via `tf.io.fromMemory`, lendo os arquivos manualmente), o que fica como trabalho futuro.

## ⚖️ Licença
Sensive18 é livre e open-source licenciado através da **MIT License**.


