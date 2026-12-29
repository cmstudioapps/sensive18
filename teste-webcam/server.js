const http = require('http');
const moderador = require('../index.js');

const PORTA = process.env.PORT || 3000;

const HTML = `<!DOCTYPE html>
<html lang="pt-br">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Teste - compararRosto (sensive18)</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    background: #0f1115;
    color: #e6e6e6;
    margin: 0;
    padding: 24px;
  }
  h1 { font-size: 1.4rem; margin-bottom: 4px; }
  p.sub { color: #9aa0a6; margin-top: 0; margin-bottom: 24px; }
  .cameras {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }
  .camera-box {
    flex: 1;
    min-width: 280px;
    background: #171a21;
    border: 1px solid #2a2f3a;
    border-radius: 12px;
    padding: 12px;
  }
  .camera-box h2 { font-size: 1rem; margin: 0 0 8px; color: #cfd3da; }
  select {
    width: 100%;
    margin-bottom: 8px;
    background: #10131a;
    color: #e6e6e6;
    border: 1px solid #2a2f3a;
    border-radius: 6px;
    padding: 6px 8px;
  }
  video, canvas, img.preview {
    width: 100%;
    border-radius: 8px;
    background: #000;
    aspect-ratio: 4 / 3;
    object-fit: cover;
  }
  canvas { display: none; }
  .controles {
    margin: 20px 0;
    background: #171a21;
    border: 1px solid #2a2f3a;
    border-radius: 12px;
    padding: 16px;
  }
  .controles .linha {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
    align-items: center;
    margin-bottom: 10px;
  }
  .controles label { font-size: 0.85rem; color: #cfd3da; display: flex; align-items: center; gap: 6px; }
  .controles input[type="number"] { width: 80px; background: #10131a; color: #e6e6e6; border: 1px solid #2a2f3a; border-radius: 6px; padding: 4px 6px; }
  button {
    background: #3b82f6;
    color: white;
    border: none;
    border-radius: 8px;
    padding: 12px 20px;
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: #2563eb; }
  button:disabled { background: #444; cursor: not-allowed; }
  button.secundario { background: #2a2f3a; }
  button.secundario:hover { background: #363c4a; }
  #resultado {
    margin-top: 20px;
    padding: 16px;
    border-radius: 12px;
    border: 1px solid #2a2f3a;
    background: #171a21;
    display: none;
  }
  #resultado.match { border-color: #22c55e; background: #10251a; }
  #resultado.no-match { border-color: #ef4444; background: #2a1414; }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-weight: 700;
    font-size: 0.9rem;
    margin-bottom: 10px;
  }
  .badge.match { background: #22c55e; color: #052e16; }
  .badge.no-match { background: #ef4444; color: #2a0a0a; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  table td { padding: 4px 8px; border-bottom: 1px solid #2a2f3a; font-size: 0.9rem; }
  table td:first-child { color: #9aa0a6; width: 45%; }
  .aviso { font-size: 0.8rem; color: #9aa0a6; margin-top: 4px; }
  pre { white-space: pre-wrap; word-break: break-all; font-size: 0.75rem; color: #777; margin-top: 10px; }
</style>
</head>
<body>

  <h1>🧪 Teste manual — compararRosto (sensive18)</h1>
  <p class="sub">Página temporária só para teste. Ligue as duas câmeras, tire as fotos e compare.</p>

  <div class="cameras">
    <div class="camera-box">
      <h2>📷 Câmera A (cadastro)</h2>
      <select id="selectA"></select>
      <video id="videoA" autoplay playsinline muted></video>
      <canvas id="canvasA"></canvas>
      <img id="previewA" class="preview" style="display:none;">
      <button id="btnCadastrar" class="secundario" style="margin-top:8px; width:100%;" disabled>📝 Cadastrar rosto (gerar template)</button>
      <p id="statusCadastro" class="aviso">Nenhum template cadastrado ainda.</p>
    </div>
    <div class="camera-box">
      <h2>📷 Câmera B (verificação / "atual")</h2>
      <select id="selectB"></select>
      <video id="videoB" autoplay playsinline muted></video>
      <canvas id="canvasB"></canvas>
      <img id="previewB" class="preview" style="display:none;">
    </div>
  </div>

  <div class="controles">
    <div class="linha">
      <label><input type="checkbox" id="modoTemplate" checked> Usar fluxo de cadastro (cadastrarRosto → template)</label>
    </div>
    <p class="aviso" id="avisoModo">✅ Modo recomendado para produção: cadastre o rosto na Câmera A primeiro (gera o <code>template</code>), depois compare a Câmera B contra esse template — igual ao desbloqueio facial real. Desmarque para comparar as duas imagens direto (sem cadastro).</p>
    <div class="linha">
      <label>Threshold <input type="number" id="threshold" value="0.65" min="0" max="1" step="0.01"></label>
      <label><input type="checkbox" id="requireRealPhoto"> Exigir foto real (CLIP)</label>
      <label>realPhotoThreshold <input type="number" id="realPhotoThreshold" value="0.5" min="0" max="1" step="0.01"></label>
    </div>
    <p class="aviso">⚠️ "Exigir foto real" usa o modelo CLIP. Se o ambiente onde este servidor roda não tiver acesso ao host de modelos (Hugging Face), a checagem falha fechada (<code>real-photo-check-failed</code>). Deixe desmarcado para testar só a comparação facial.</p>
    <div class="linha">
      <button id="btnIniciar">▶️ Iniciar câmeras</button>
      <button id="btnComparar" disabled>📸 Tirar foto e comparar</button>
      <button id="btnRefazer" class="secundario" style="display:none;">↺ Tirar fotos novamente</button>
    </div>
  </div>

  <div id="resultado"></div>

<script>
const videoA = document.getElementById('videoA');
const videoB = document.getElementById('videoB');
const canvasA = document.getElementById('canvasA');
const canvasB = document.getElementById('canvasB');
const previewA = document.getElementById('previewA');
const previewB = document.getElementById('previewB');
const selectA = document.getElementById('selectA');
const selectB = document.getElementById('selectB');
const btnIniciar = document.getElementById('btnIniciar');
const btnCadastrar = document.getElementById('btnCadastrar');
const statusCadastro = document.getElementById('statusCadastro');
const modoTemplate = document.getElementById('modoTemplate');
const avisoModo = document.getElementById('avisoModo');
const btnComparar = document.getElementById('btnComparar');
const btnRefazer = document.getElementById('btnRefazer');
const resultadoDiv = document.getElementById('resultado');

let streamA, streamB;
let templateCadastrado = null;

function atualizarModo() {
  const usaTemplate = modoTemplate.checked;
  btnCadastrar.style.display = usaTemplate ? 'block' : 'none';
  if (usaTemplate) {
    avisoModo.innerHTML = '✅ Modo recomendado para produção: cadastre o rosto na Câmera A primeiro (gera o <code>template</code>), depois compare a Câmera B contra esse template — igual ao desbloqueio facial real. Desmarque para comparar as duas imagens direto (sem cadastro).';
    btnComparar.disabled = !streamB || !templateCadastrado;
  } else {
    avisoModo.textContent = 'Modo direto: compara a foto da Câmera A com a foto da Câmera B, sem gerar template.';
    btnComparar.disabled = !streamA || !streamB;
  }
}
modoTemplate.addEventListener('change', atualizarModo);

async function listarCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cameras = devices.filter(d => d.kind === 'videoinput');
  [selectA, selectB].forEach((sel, i) => {
    sel.innerHTML = '';
    cameras.forEach((cam, idx) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label || ('Câmera ' + (idx + 1));
      sel.appendChild(opt);
    });
    if (cameras[i]) sel.value = cameras[i].deviceId;
  });
}

async function abrirCamera(video, deviceId, streamAnterior) {
  if (streamAnterior) streamAnterior.getTracks().forEach(t => t.stop());
  const constraints = { video: deviceId ? { deviceId: { exact: deviceId } } : true };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  video.srcObject = stream;
  return stream;
}

btnIniciar.addEventListener('click', async () => {
  try {
    btnIniciar.disabled = true;
    btnIniciar.textContent = 'Pedindo permissão...';
    streamA = await abrirCamera(videoA, null, null);
    await listarCameras();
    streamB = await abrirCamera(videoB, selectB.value || null, null);
    btnCadastrar.disabled = false;
    btnIniciar.textContent = '✅ Câmeras ligadas';
    atualizarModo();
  } catch (e) {
    alert('Não foi possível acessar as câmeras: ' + e.message);
    btnIniciar.disabled = false;
    btnIniciar.textContent = '▶️ Iniciar câmeras';
  }
});

selectA.addEventListener('change', async () => { streamA = await abrirCamera(videoA, selectA.value, streamA); });
selectB.addEventListener('change', async () => { streamB = await abrirCamera(videoB, selectB.value, streamB); });

function capturar(video, canvas) {
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.9);
}

function mostrarFoto(dataUrl, video, img) {
  img.src = dataUrl;
  img.style.display = 'block';
  video.style.display = 'none';
}

function mostrarCamera(video, img) {
  img.style.display = 'none';
  video.style.display = 'block';
}

function lerOptions() {
  return {
    threshold: parseFloat(document.getElementById('threshold').value),
    requireRealPhoto: document.getElementById('requireRealPhoto').checked,
    realPhotoThreshold: parseFloat(document.getElementById('realPhotoThreshold').value)
  };
}

btnCadastrar.addEventListener('click', async () => {
  btnCadastrar.disabled = true;
  btnCadastrar.textContent = 'Cadastrando...';
  statusCadastro.textContent = 'Gerando template...';
  templateCadastrado = null;
  atualizarModo();

  const fotoA = capturar(videoA, canvasA);
  mostrarFoto(fotoA, videoA, previewA);

  try {
    const resp = await fetch('/cadastrar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imagem: fotoA, options: lerOptions() })
    });
    const data = await resp.json();
    if (!data.ok || !data.resultado.success) {
      const motivo = data.ok ? data.resultado.reason : data.erro;
      let detalhe = '';
      if (data.ok && (data.resultado.imageType !== undefined || data.resultado.realPhotoScore !== undefined)) {
        detalhe = ' (imageType: ' + data.resultado.imageType + ', realPhotoScore: ' + data.resultado.realPhotoScore + ')';
      }
      statusCadastro.textContent = '❌ Falha no cadastro: ' + motivo + detalhe;
      templateCadastrado = null;
    } else {
      templateCadastrado = data.resultado.template;
      statusCadastro.textContent = '✅ Template gerado (descriptorSize: ' + data.resultado.descriptorSize + ', templateVersion: ' + data.resultado.templateVersion + ')';
    }
  } catch (e) {
    statusCadastro.textContent = '❌ Erro: ' + e.message;
    templateCadastrado = null;
  } finally {
    btnCadastrar.disabled = false;
    btnCadastrar.textContent = '📝 Cadastrar rosto (gerar template)';
    atualizarModo();
  }
});

btnComparar.addEventListener('click', async () => {
  btnComparar.disabled = true;
  btnComparar.textContent = 'Comparando...';
  resultadoDiv.style.display = 'none';

  const fotoB = capturar(videoB, canvasB);
  mostrarFoto(fotoB, videoB, previewB);
  btnRefazer.style.display = 'inline-block';

  const options = lerOptions();
  const usaTemplate = modoTemplate.checked;
  const payload = usaTemplate
    ? { imagemAtual: fotoB, template: templateCadastrado, options }
    : { imagemAtual: fotoB, imagemCadastrada: capturar(videoA, canvasA), options };

  if (usaTemplate && !payload.template) {
    exibirResultado({ ok: false, erro: 'Cadastre o rosto na Câmera A primeiro (botão "Cadastrar rosto").' });
    btnComparar.disabled = false;
    btnComparar.textContent = '📸 Tirar foto e comparar';
    return;
  }

  if (!usaTemplate) mostrarFoto(payload.imagemCadastrada, videoA, previewA);

  try {
    const resp = await fetch('/comparar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    exibirResultado(data);
  } catch (e) {
    exibirResultado({ ok: false, erro: e.message });
  } finally {
    btnComparar.disabled = false;
    btnComparar.textContent = '📸 Tirar foto e comparar';
  }
});

btnRefazer.addEventListener('click', () => {
  mostrarCamera(videoB, previewB);
  if (!modoTemplate.checked) mostrarCamera(videoA, previewA);
  btnRefazer.style.display = 'none';
  resultadoDiv.style.display = 'none';
});

function exibirResultado(data) {
  resultadoDiv.style.display = 'block';
  if (!data.ok) {
    resultadoDiv.className = 'no-match';
    resultadoDiv.innerHTML = '<span class="badge no-match">ERRO</span><p>' + data.erro + '</p>';
    return;
  }
  const r = data.resultado;
  resultadoDiv.className = r.isMatch ? 'match' : 'no-match';
  resultadoDiv.innerHTML =
    '<span class="badge ' + (r.isMatch ? 'match' : 'no-match') + '">' + (r.isMatch ? 'MESMA PESSOA ✅' : 'NÃO RECONHECIDO ❌') + '</span>' +
    '<table>' +
      '<tr><td>similarity</td><td>' + r.similarity + '</td></tr>' +
      '<tr><td>threshold</td><td>' + r.threshold + '</td></tr>' +
      '<tr><td>reason</td><td>' + r.reason + '</td></tr>' +
      '<tr><td>stage</td><td>' + r.stage + '</td></tr>' +
      '<tr><td>comparedWith</td><td>' + r.comparedWith + '</td></tr>' +
      '<tr><td>faceCount</td><td>' + r.faceCount + '</td></tr>' +
      '<tr><td>imageType</td><td>' + r.imageType + '</td></tr>' +
      '<tr><td>realPhotoScore</td><td>' + r.realPhotoScore + '</td></tr>' +
    '</table>' +
    '<pre>' + JSON.stringify(r, null, 2) + '</pre>';
}
</script>
</body>
</html>`;

// Ferramenta de teste local: escuta só em 127.0.0.1 (nunca na rede) e limita
// o corpo das requisições — foto de webcam em base64 cabe folgado em 15MB.
const LIMITE_CORPO_BYTES = 15 * 1024 * 1024;

function lerCorpo(req, res, aoTerminar) {
  let body = '';
  let tamanho = 0;
  let recusado = false;
  req.on('data', (chunk) => {
    if (recusado) return;
    tamanho += chunk.length;
    if (tamanho > LIMITE_CORPO_BYTES) {
      recusado = true;
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, erro: 'Corpo da requisição grande demais (limite de 15MB).' }));
      req.resume(); // drena o resto sem acumular, sem derrubar o servidor
      return;
    }
    body += chunk;
  });
  req.on('end', () => { if (!recusado) aoTerminar(body); });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
    return;
  }

  if (req.method === 'POST' && req.url === '/comparar') {
    lerCorpo(req, res, async (body) => {
      try {
        const { imagemAtual, imagemCadastrada, template, options } = JSON.parse(body);
        const segundoParametro = template !== undefined ? template : imagemCadastrada;
        const resultado = await moderador.compararRosto(imagemAtual, segundoParametro, options || {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, resultado }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, erro: e.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/cadastrar') {
    lerCorpo(req, res, async (body) => {
      try {
        const { imagem, options } = JSON.parse(body);
        const resultado = await moderador.cadastrarRosto(imagem, options || {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, resultado }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, erro: e.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Não encontrado.');
});

server.listen(PORTA, '127.0.0.1', () => {
  console.log('Servidor de teste rodando em http://localhost:' + PORTA);
});
