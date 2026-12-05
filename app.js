const cdnBase = 'libs/pdf.worker.min.js';
pdfjsLib.GlobalWorkerOptions.workerSrc = 'libs/pdf.worker.min.js';
lucide.createIcons();

// Estado Global de la Aplicación
const state = {
    bookId: null,
    pdfDoc: null,
    pageFlip: null,
    pagesData: [],
    detectedOrientation: 'portrait',
    zoomLevel: 1,
    autoPlayTimer: null,
    hotspotEditMode: false,
    hotspots: [], // Guarda { pageIndex, xPct, yPct, type, title, url }
    textCache: [], // Guarda texto extraído para búsqueda rápida

    config: {
        orientation: 'auto',
        displayMode: 'double',
        hardCover: true,
        flipTime: 800,
        shadowOpacity: 0.5,
        autoPlayInterval: 3000,
        soundEnabled: true,
        soundType: 'crisp',
        volume: 0.7,
        accentColor: '#6366f1',
        bgType: 'solid',
        bgColor1: '#1e1e2e',
        bgColor2: '#0f172a',
        bgImage: null
    }
};

// 1. MOTOR DE SONIDO PROCEDURAL (WEB AUDIO API)
class PaperSoundEngine {
    constructor() {
        this.ctx = null;
    }

    playFlipSound(type = 'crisp', volume = 0.7) {
        if (!state.config.soundEnabled || volume <= 0) return;
        if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();

        const duration = type === 'cardboard' ? 0.35 : 0.22;
        const bufferSize = this.ctx.sampleRate * duration;
        const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
        const data = buffer.getChannelData(0);

        for (let i = 0; i < bufferSize; i++) {
            const envelope = Math.sin((i / bufferSize) * Math.PI);
            data[i] = (Math.random() * 2 - 1) * envelope;
        }

        const noise = this.ctx.createBufferSource();
        noise.buffer = buffer;

        const filter = this.ctx.createBiquadFilter();
        filter.type = 'bandpass';
        if (type === 'crisp') filter.frequency.value = 1800;
        else if (type === 'soft') filter.frequency.value = 900;
        else filter.frequency.value = 500;

        const gainNode = this.ctx.createGain();
        gainNode.gain.setValueAtTime(volume * 0.6, this.ctx.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, this.ctx.currentTime + duration);

        noise.connect(filter);
        filter.connect(gainNode);
        gainNode.connect(this.ctx.destination);

        noise.start();
    }
}
const soundEngine = new PaperSoundEngine();

// 2. CARGA PROGRESIVA Y RENDERIZADO BAJO DEMANDA (VIRTUALIZACIÓN)
document.getElementById('pdfInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    document.getElementById('fileNameDisplay').textContent = file.name;
    showLoader(true, 'Abriendo libro al instante...');

    const localUrl = URL.createObjectURL(file);
    await loadPDF(localUrl);
});

async function loadPDF(url) {
    state.pdfDoc = await pdfjsLib.getDocument(url).promise;
    const totalPages = state.pdfDoc.numPages;

    document.getElementById('totalPages').textContent = totalPages;
    document.getElementById('pageInput').max = totalPages;
    state.pagesData = new Array(totalPages).fill(null);

    // Leer solo la página 1 para obtener proporciones y abrir en <2 segundos
    const firstPage = await state.pdfDoc.getPage(1);
    const baseViewport = firstPage.getViewport({ scale: 1 });
    state.detectedOrientation = baseViewport.width > baseViewport.height ? 'landscape' : 'portrait';
    state.basePageSize = { width: baseViewport.width, height: baseViewport.height };

    // Preparar contenedor de miniaturas vacías (carga perezosa)
    const thumbsContainer = document.getElementById('tocThumbnailsList');
    thumbsContainer.innerHTML = '';
    for (let i = 1; i <= totalPages; i++) {
        const thumbCard = document.createElement('div');
        thumbCard.className = 'thumb-card';
        thumbCard.id = `thumb-${i}`;
        thumbCard.innerHTML = `<div class="thumb-placeholder" style="height:90px; display:flex; align-items:center; justify-content:center; color:#6b7280; font-size:0.75rem;">Pág. ${i}</div><span>Pág. ${i}</span>`;
        thumbCard.onclick = () => goToPage(i - 1);
        thumbsContainer.appendChild(thumbCard);
    }

    await extractInteractiveOutline();
    buildFlipbook();
    
    // Renderizar inmediatamente las primeras 4 páginas y ocultar el cargador
    await renderVisibleWindow(0);
    showLoader(false);

    // Iniciar generación silenciosa de miniaturas en segundo plano
    generateThumbnailsBackground(totalPages);
}

// Renderiza únicamente la ventana activa (actual, -2 y +3) según el nivel de zoom
async function renderVisibleWindow(centerIndex) {
    if (!state.pdfDoc) return;
    const total = state.pdfDoc.numPages;
    const start = Math.max(0, centerIndex - 2);
    const end = Math.min(total - 1, centerIndex + 3);
    
    // Escala dinámica: sube la resolución automáticamente al hacer zoom (Vectorización nítida)
    const targetScale = Math.min(Math.max(1.6 * state.zoomLevel, 1.6), 3.5);

    for (let idx = start; idx <= end; idx++) {
        await renderSinglePage(idx, targetScale);
        renderPageAnnotations(idx);
    }
}

async function renderSinglePage(pageIndex, scale) {
    const cached = state.pagesData[pageIndex];
    // Si ya está renderizada con igual o mayor calidad, no repetir trabajo
    if (cached && cached.renderedScale >= scale) return;

    const page = await state.pdfDoc.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    canvas.width = viewport.width;
    canvas.height = viewport.height;

    await page.render({ canvasContext: ctx, viewport }).promise;
    const imgUrl = canvas.toDataURL('image/jpeg', 0.88);

    state.pagesData[pageIndex] = {
        pageNum: pageIndex + 1,
        imgUrl,
        width: viewport.width,
        height: viewport.height,
        renderedScale: scale
    };

    // Inyectar la imagen nítida en la página del Flipbook si ya existe en el DOM
    const pageImgEl = document.getElementById(`flip-page-img-${pageIndex}`);
    if (pageImgEl) {
        pageImgEl.src = imgUrl;
        pageImgEl.style.opacity = '1';
    }
}

// Genera miniaturas ligeras en segundo plano sin trabar la lectura
async function generateThumbnailsBackground(totalPages) {
    for (let i = 1; i <= totalPages; i++) {
        if (!state.pdfDoc) break;
        await new Promise(r => setTimeout(r, 40)); // Pausa de 40ms para fluidez total
        const page = await state.pdfDoc.getPage(i);
        const vp = page.getViewport({ scale: 0.35 });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width;
        canvas.height = vp.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        
        const thumbCard = document.getElementById(`thumb-${i}`);
        if (thumbCard) {
            thumbCard.innerHTML = `<img src="${canvas.toDataURL('image/jpeg', 0.7)}"><span>Pág. ${i}</span>`;
        }
    }
}

// 3. GENERACIÓN DE ÍNDICE INTERACTIVO
async function extractInteractiveOutline() {
    const outlineContainer = document.getElementById('tocOutlineList');
    outlineContainer.innerHTML = '';

    const outline = await state.pdfDoc.getOutline();
    if (!outline || outline.length === 0) {
        outlineContainer.innerHTML = `<p style="color:#9ca3af; font-size:0.85rem; text-align:center; margin-top:20px;">
            Este PDF no contiene marcadores de capítulos. Usa la pestaña <b>Miniaturas</b> para navegar.
        </p>`;
        return;
    }

    const renderItems = async (items, level = 0) => {
        for (const item of items) {
            let pageIndex = 0;
            if (typeof item.dest === 'string') {
                const dest = await state.pdfDoc.getDestination(item.dest);
                if (dest) pageIndex = await state.pdfDoc.getPageIndex(dest[0]);
            } else if (Array.isArray(item.dest)) {
                pageIndex = await state.pdfDoc.getPageIndex(item.dest[0]);
            }

            const div = document.createElement('div');
            div.className = 'outline-item';
            div.style.paddingLeft = `${10 + level * 14}px`;
            div.innerHTML = `<span>${item.title}</span><span>${pageIndex + 1}</span>`;
            div.onclick = () => goToPage(pageIndex);
            outlineContainer.appendChild(div);

            if (item.items && item.items.length > 0) {
                await renderItems(item.items, level + 1);
            }
        }
    };

    await renderItems(outline);
}

// 4. CONSTRUCCIÓN Y FÍSICAS DEL FLIPBOOK (VIRTUALIZADO)
function buildFlipbook() {
    if (!state.pdfDoc || !state.basePageSize) return;

    const container = document.getElementById('flipbookContainer');
    const prevIndex = state.pageFlip ? state.pageFlip.getCurrentPageIndex() : 0;
    if (state.pageFlip) {
        state.pageFlip.destroy();
    }
    container.innerHTML = '';

    const stage = document.getElementById('bookStage');
    const maxH = stage.clientHeight - 40;
    const maxW = stage.clientWidth - 40;

    const aspectRatio = state.basePageSize.width / state.basePageSize.height;

    let pageHeight = Math.min(maxH, 680);
    let pageWidth = pageHeight * aspectRatio;

    const isSingle = state.config.displayMode === 'single';
    const totalBookWidth = isSingle ? pageWidth : pageWidth * 2;

    if (totalBookWidth > maxW) {
        const scaleDown = maxW / totalBookWidth;
        pageWidth *= scaleDown;
        pageHeight *= scaleDown;
    }

    const totalPages = state.pdfDoc.numPages;

    for (let idx = 0; idx < totalPages; idx++) {
        const pageDiv = document.createElement('div');
        pageDiv.className = 'page-wrapper';
        if (state.config.hardCover && (idx === 0 || idx === totalPages - 1)) {
            pageDiv.dataset.density = 'hard';
        } else {
            pageDiv.dataset.density = 'soft';
        }

        const cached = state.pagesData[idx];
        const imgSrc = cached ? cached.imgUrl : '';
        const opacity = cached ? '1' : '0';

        pageDiv.innerHTML = `<img id="flip-page-img-${idx}" src="${imgSrc}" style="width:100%; height:100%; object-fit:fill; opacity:${opacity}; transition: opacity 0.25s ease;">`;
        container.appendChild(pageDiv);
    }

    state.pageFlip = new St.PageFlip(container, {
        width: Math.round(pageWidth),
        height: Math.round(pageHeight),
        size: 'fixed',
        minWidth: 200,
        maxWidth: 1600,
        minHeight: 250,
        maxHeight: 1200,
        maxShadowOpacity: parseFloat(state.config.shadowOpacity),
        showCover: state.config.hardCover,
        mobileScrollSupport: false,
        flippingTime: parseInt(state.config.flipTime),
        usePortrait: isSingle
    });

    state.pageFlip.loadFromHTML(document.querySelectorAll('.page-wrapper'));

    state.pageFlip.on('flip', (e) => {
        soundEngine.playFlipSound(state.config.soundType, state.config.volume);
        document.getElementById('pageInput').value = e.data + 1;
        renderVisibleWindow(e.data);
    });

    if (prevIndex > 0) {
        setTimeout(() => state.pageFlip.turnToPage(prevIndex), 30);
    }
    document.getElementById('pageInput').value = prevIndex + 1;
}

function goToPage(index) {
    if (!state.pageFlip) return;
    state.pageFlip.flip(index);
}

// 5. CONTROLES DE USUARIO EN TIEMPO REAL
document.getElementById('orientationSelect').addEventListener('change', (e) => {
    state.config.orientation = e.target.value;
    buildFlipbook();
});

document.getElementById('displayModeSelect').addEventListener('change', (e) => {
    state.config.displayMode = e.target.value;
    buildFlipbook();
});

document.getElementById('hardCoverCheck').addEventListener('change', (e) => {
    state.config.hardCover = e.target.checked;
    buildFlipbook();
});

document.getElementById('flipTimeRange').addEventListener('input', (e) => {
    state.config.flipTime = e.target.value;
    document.getElementById('flipTimeVal').textContent = `${e.target.value} ms`;
    buildFlipbook();
});

document.getElementById('shadowRange').addEventListener('input', (e) => {
    state.config.shadowOpacity = e.target.value;
    document.getElementById('shadowVal').textContent = `${Math.round(e.target.value * 100)}%`;
    buildFlipbook();
});

document.getElementById('autoPlayRange').addEventListener('input', (e) => {
    state.config.autoPlayInterval = e.target.value * 1000;
    document.getElementById('autoPlayVal').textContent = `${e.target.value} s`;
});

document.getElementById('soundEnabledCheck').addEventListener('change', (e) => {
    state.config.soundEnabled = e.target.checked;
});

document.getElementById('soundTypeSelect').addEventListener('change', (e) => {
    state.config.soundType = e.target.value;
    soundEngine.playFlipSound(state.config.soundType, state.config.volume);
});

document.getElementById('volumeRange').addEventListener('input', (e) => {
    state.config.volume = parseFloat(e.target.value);
    document.getElementById('volumeVal').textContent = `${Math.round(e.target.value * 100)}%`;
});

document.getElementById('accentColorPicker').addEventListener('input', (e) => {
    state.config.accentColor = e.target.value;
    document.documentElement.style.setProperty('--accent-color', e.target.value);
});

const viewport = document.getElementById('viewportArea');
document.getElementById('bgTypeSelect').addEventListener('change', (e) => {
    state.config.bgType = e.target.value;
    document.getElementById('bgColor1Row').style.display = ['solid', 'gradient'].includes(e.target.value) ? 'flex' : 'none';
    document.getElementById('bgColor2Row').style.display = e.target.value === 'gradient' ? 'flex' : 'none';
    document.getElementById('bgImageRow').style.display = e.target.value === 'image' ? 'flex' : 'none';
    applyBackground();
});

document.getElementById('bgColor1').addEventListener('input', (e) => { state.config.bgColor1 = e.target.value; applyBackground(); });
document.getElementById('bgColor2').addEventListener('input', (e) => { state.config.bgColor2 = e.target.value; applyBackground(); });
document.getElementById('bgImageInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
        state.config.bgImage = URL.createObjectURL(file);
        applyBackground();
    }
});

function applyBackground() {
    viewport.classList.remove('wood-bg');
    viewport.style.backgroundImage = 'none';

    if (state.config.bgType === 'solid') {
        viewport.style.backgroundColor = state.config.bgColor1;
    } else if (state.config.bgType === 'gradient') {
        viewport.style.backgroundImage = `linear-gradient(135deg, ${state.config.bgColor1}, ${state.config.bgColor2})`;
    } else if (state.config.bgType === 'wood') {
        viewport.classList.add('wood-bg');
    } else if (state.config.bgType === 'image' && state.config.bgImage) {
        viewport.style.backgroundImage = `url(${state.config.bgImage})`;
    }
}

// 6. NAVEGACIÓN, ZOOM, AUTOPLAY Y GUARDADO
document.getElementById('prevPageBtn').onclick = () => state.pageFlip?.flipPrev();
document.getElementById('nextPageBtn').onclick = () => state.pageFlip?.flipNext();
document.getElementById('firstPageBtn').onclick = () => goToPage(0);
document.getElementById('lastPageBtn').onclick = () => goToPage(state.pagesData.length - 1);

document.getElementById('pageInput').addEventListener('change', (e) => {
    const p = parseInt(e.target.value) - 1;
    if (p >= 0 && p < state.pagesData.length) goToPage(p);
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') state.pageFlip?.flipNext();
    if (e.key === 'ArrowLeft') state.pageFlip?.flipPrev();
});

document.getElementById('autoPlayBtn').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (state.autoPlayTimer) {
        clearInterval(state.autoPlayTimer);
        state.autoPlayTimer = null;
        btn.innerHTML = `<i data-lucide="play"></i>`;
    } else {
        state.autoPlayTimer = setInterval(() => state.pageFlip?.flipNext(), state.config.autoPlayInterval);
        btn.innerHTML = `<i data-lucide="pause"></i>`;
    }
    lucide.createIcons();
});

function updateZoom(newZoom) {
    state.zoomLevel = Math.min(Math.max(newZoom, 0.6), 2.5);
    document.getElementById('bookStage').style.transform = `scale(${state.zoomLevel})`;
    const disp = document.getElementById('zoomLevelDisplay');
    if (disp) disp.textContent = `${Math.round(state.zoomLevel * 100)}%`;

    if (state.pageFlip) {
        renderVisibleWindow(state.pageFlip.getCurrentPageIndex());
    }
}

document.getElementById('zoomInBtn').onclick = () => updateZoom(state.zoomLevel + 0.2);
document.getElementById('zoomOutBtn').onclick = () => updateZoom(state.zoomLevel - 0.2);

document.getElementById('fullscreenBtn').onclick = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen();
    else document.exitFullscreen();
};

document.getElementById('toggleSidebarBtn').onclick = () => {
    document.getElementById('sidebar').classList.add('collapsed');
    document.getElementById('openSidebarBtn').style.display = 'flex';
    setTimeout(buildFlipbook, 320);
};
document.getElementById('openSidebarBtn').onclick = () => {
    document.getElementById('sidebar').classList.remove('collapsed');
    document.getElementById('openSidebarBtn').style.display = 'none';
    setTimeout(buildFlipbook, 320);
};

document.getElementById('tocToggleBtn').onclick = () => document.getElementById('tocDrawer').classList.toggle('open');
document.getElementById('closeTocBtn').onclick = () => document.getElementById('tocDrawer').classList.remove('open');

document.querySelectorAll('.toc-tab').forEach(tab => {
    tab.onclick = () => {
        document.querySelectorAll('.toc-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const target = tab.dataset.tab;
        document.getElementById('tocOutlineList').style.display = target === 'outline' ? 'block' : 'none';
        document.getElementById('tocThumbnailsList').style.display = target === 'thumbnails' ? 'grid' : 'none';
    };
});

document.getElementById('saveConfigBtn').onclick = async () => {
    if (!state.bookId) return alert('Primero sube un archivo PDF.');
    await fetch(`/api/config/${state.bookId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state.config)
    });
    alert('Configuración guardada en el servidor.');
};

function showLoader(show, text = '') {
    document.getElementById('loaderOverlay').style.display = show ? 'flex' : 'none';
    document.getElementById('loaderText').textContent = text;
}

// ==========================================
// 7. ADAPTACIÓN AUTOMÁTICA A PANTALLA Y ZOOM
// ==========================================
let resizeTimer;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
        if (state.pagesData.length > 0 && state.pageFlip) {
            const currentPage = state.pageFlip.getCurrentPageIndex();
            buildFlipbook();
            setTimeout(() => state.pageFlip.turnToPage(currentPage), 50);
        }
    }, 250);
});

// Ajustar automáticamente en móviles al cargar
if (window.innerWidth <= 900) {
    state.config.displayMode = 'single';
    document.getElementById('displayModeSelect').value = 'single';
}

// Zoom con Ctrl + Rueda del ratón
document.getElementById('bookStage').addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.12 : -0.12;
        state.zoomLevel = Math.min(Math.max(state.zoomLevel + delta, 0.6), 2.2);
        document.getElementById('bookStage').style.transform = `scale(${state.zoomLevel})`;
    }
}, { passive: false });

// Guardar ajustes en el navegador (Funciona 100% en Vercel)
document.getElementById('saveConfigBtn').onclick = () => {
    localStorage.setItem('flipbook_studio_config', JSON.stringify(state.config));
    alert('✅ Ajustes guardados en tu navegador.');
};

// Cargar ajustes guardados al iniciar
(function loadSavedConfig() {
    const saved = localStorage.getItem('flipbook_studio_config');
    if (!saved) return;
    try {
        Object.assign(state.config, JSON.parse(saved));
        document.getElementById('orientationSelect').value = state.config.orientation;
        document.getElementById('displayModeSelect').value = state.config.displayMode;
        document.getElementById('hardCoverCheck').checked = state.config.hardCover;
        document.getElementById('flipTimeRange').value = state.config.flipTime;
        document.getElementById('flipTimeVal').textContent = `${state.config.flipTime} ms`;
        document.getElementById('shadowRange').value = state.config.shadowOpacity;
        document.getElementById('shadowVal').textContent = `${Math.round(state.config.shadowOpacity * 100)}%`;
        document.getElementById('soundEnabledCheck').checked = state.config.soundEnabled;
        document.getElementById('soundTypeSelect').value = state.config.soundType;
        document.getElementById('volumeRange').value = state.config.volume;
        document.getElementById('volumeVal').textContent = `${Math.round(state.config.volume * 100)}%`;
        document.getElementById('accentColorPicker').value = state.config.accentColor;
        document.documentElement.style.setProperty('--accent-color', state.config.accentColor);
        document.getElementById('bgTypeSelect').value = state.config.bgType;
        document.getElementById('bgColor1').value = state.config.bgColor1;
        document.getElementById('bgColor2').value = state.config.bgColor2;
        applyBackground();
    } catch (e) {}
})();

// ==========================================
// 8. EXPORTADOR PRO A ARCHIVO HTML ÚNICO
// ==========================================
document.getElementById('exportHtmlBtn').onclick = async () => {
    if (state.pagesData.length === 0) {
        return alert('⚠️ Primero sube un libro en PDF para poder exportarlo.');
    }

    showLoader(true, 'Empaquetando libro interactivo autónomo...');

    try {
        // Leer el motor 3D local para incrustarlo dentro del HTML exportado
        const pageFlipCode = await fetch('libs/page-flip.min.js').then(r => r.text());
        const fileName = document.getElementById('fileNameDisplay').textContent.replace(/\.pdf$/i, '') || 'mi-flipbook';
        const pagesJson = JSON.stringify(state.pagesData);
        const configJson = JSON.stringify(state.config);

        const standaloneHtml = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${fileName} - Flipbook Interactivo</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, sans-serif; }
  body { height: 100vh; overflow: hidden; display: flex; flex-direction: column; justify-content: center; align-items: center; background: ${state.config.bgColor1}; color: #fff; background-size: cover; background-position: center; }
  body.wood { background-image: radial-gradient(circle, rgba(0,0,0,0.2) 0%, rgba(0,0,0,0.7) 100%), repeating-linear-gradient(90deg, #3e2723 0px, #4e342e 40px, #3e2723 80px); }
  #stage { flex: 1; width: 100%; display: flex; justify-content: center; align-items: center; padding: 16px 16px 76px 16px; transition: transform 0.2s; }
  .page { background: white; overflow: hidden; }
  .page img { width: 100%; height: 100%; object-fit: fill; display: block; }
  .bar { position: fixed; bottom: 16px; background: rgba(17,24,39,0.9); backdrop-filter: blur(8px); padding: 8px 20px; border-radius: 50px; display: flex; align-items: center; gap: 16px; box-shadow: 0 8px 25px rgba(0,0,0,0.5); z-index: 50; }
  .bar button { background: transparent; border: none; color: white; font-size: 1.1rem; cursor: pointer; padding: 4px 8px; border-radius: 6px; }
  .bar button:hover { color: ${state.config.accentColor}; background: rgba(255,255,255,0.1); }
  .counter { font-size: 0.9rem; color: #cbd5e1; }
</style>
<script>${pageFlipCode}<\/script>
</head>
<body>
<div id="stage"><div id="book"></div></div>
<div class="bar">
  <button onclick="pf.flipPrev()" title="Anterior">◀</button>
  <span class="counter">Página <b id="cur">1</b> de <b id="tot">0</b></span>
  <button onclick="pf.flipNext()" title="Siguiente">▶</button>
  <button onclick="toggleFull()" title="Pantalla Completa">⛶</button>
</div>
<script>
  const pages = ${pagesJson};
  const cfg = ${configJson};
  document.getElementById('tot').textContent = pages.length;

  if (cfg.bgType === 'gradient') document.body.style.backgroundImage = 'linear-gradient(135deg, ' + cfg.bgColor1 + ', ' + cfg.bgColor2 + ')';
  else if (cfg.bgType === 'wood') document.body.classList.add('wood');

  let audioCtx = null;
  function playSound() {
    if (!cfg.soundEnabled || cfg.volume <= 0) return;
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const dur = cfg.soundType === 'cardboard' ? 0.35 : 0.22;
    const buf = audioCtx.createBuffer(1, audioCtx.sampleRate * dur, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.sin((i / data.length) * Math.PI);
    const src = audioCtx.createBufferSource(); src.buffer = buf;
    const flt = audioCtx.createBiquadFilter(); flt.type = 'bandpass';
    flt.frequency.value = cfg.soundType === 'crisp' ? 1800 : (cfg.soundType === 'soft' ? 900 : 500);
    const gain = audioCtx.createGain(); gain.gain.setValueAtTime(cfg.volume * 0.6, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + dur);
    src.connect(flt); flt.connect(gain); gain.connect(audioCtx.destination); src.start();
  }

  let pf = null;
  function initBook() {
    const curPage = pf ? pf.getCurrentPageIndex() : 0;
    if (pf) pf.destroy();
    const book = document.getElementById('book');
    book.innerHTML = '';
    const stage = document.getElementById('stage');
    const isSingle = cfg.displayMode === 'single' || window.innerWidth <= 800;
    const ratio = pages[0].width / pages[0].height;
    let h = Math.min(stage.clientHeight - 30, 750);
    let w = h * ratio;
    const totW = isSingle ? w : w * 2;
    if (totW > stage.clientWidth - 30) { const s = (stage.clientWidth - 30) / totW; w *= s; h *= s; }

    pages.forEach((p, idx) => {
      const div = document.createElement('div');
      div.className = 'page';
      div.dataset.density = (cfg.hardCover && (idx === 0 || idx === pages.length - 1)) ? 'hard' : 'soft';
      div.innerHTML = '<img src="' + p.imgUrl + '">';
      book.appendChild(div);
    });

    pf = new St.PageFlip(book, {
      width: Math.round(w), height: Math.round(h), size: 'fixed',
      maxShadowOpacity: parseFloat(cfg.shadowOpacity), showCover: cfg.hardCover,
      flippingTime: parseInt(cfg.flipTime), usePortrait: isSingle
    });
    pf.loadFromHTML(document.querySelectorAll('.page'));
    pf.on('flip', (e) => { playSound(); document.getElementById('cur').textContent = e.data + 1; });
    if (curPage > 0) setTimeout(() => pf.turnToPage(curPage), 50);
  }

  window.addEventListener('resize', () => { clearTimeout(window._rt); window._rt = setTimeout(initBook, 250); });
  document.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') pf.flipNext(); if (e.key === 'ArrowLeft') pf.flipPrev(); });
  function toggleFull() { if (!document.fullscreenElement) document.documentElement.requestFullscreen(); else document.exitFullscreen(); }
  initBook();
<\/script>
</body>
</html>`;

        // Descargar el archivo HTML generado
        const blob = new Blob([standaloneHtml], { type: 'text/html;charset=utf-8' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${fileName}-flipbook.html`;
        link.click();
    } catch (err) {
        alert('Error al exportar el libro: ' + err.message);
    } finally {
        showLoader(false);
    }
};

// ==========================================
// 9. BUSCADOR INTELIGENTE DE TEXTO EN PDF
// ==========================================
document.querySelectorAll('.toc-tab').forEach(tab => {
    tab.onclick = () => {
        document.querySelectorAll('.toc-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const target = tab.dataset.tab;
        document.getElementById('tocOutlineList').style.display = target === 'outline' ? 'block' : 'none';
        document.getElementById('tocThumbnailsList').style.display = target === 'thumbnails' ? 'grid' : 'none';
        document.getElementById('tocSearchPanel').style.display = target === 'search' ? 'block' : 'none';
        document.getElementById('tocBookmarksList').style.display = target === 'bookmarks' ? 'block' : 'none';
    };
});

async function searchInPDF() {
    if (!state.pdfDoc) return;
    const query = document.getElementById('pdfSearchInput').value.trim().toLowerCase();
    const resultsDiv = document.getElementById('pdfSearchResults');
    if (query.length < 2) {
        resultsDiv.innerHTML = '<p style="color:#9ca3af; font-size:0.8rem;">Escribe al menos 2 letras.</p>';
        return;
    }

    resultsDiv.innerHTML = '<p style="color:#9ca3af; font-size:0.8rem;">Buscando en todo el libro...</p>';
    const matches = [];

    for (let i = 1; i <= state.pdfDoc.numPages; i++) {
        if (!state.textCache[i]) {
            const page = await state.pdfDoc.getPage(i);
            const content = await page.getTextContent();
            state.textCache[i] = content.items.map(item => item.str).join(' ');
        }
        const fullText = state.textCache[i];
        const idx = fullText.toLowerCase().indexOf(query);
        if (idx !== -1) {
            const snippet = fullText.substring(Math.max(0, idx - 25), Math.min(fullText.length, idx + query.length + 35));
            matches.push({ pageNum: i, snippet });
        }
    }

    if (matches.length === 0) {
        resultsDiv.innerHTML = '<p style="color:#9ca3af; font-size:0.85rem;">No se encontraron coincidencias.</p>';
        return;
    }

    resultsDiv.innerHTML = `<p style="color:var(--accent-color); font-size:0.8rem; margin-bottom:8px;">${matches.length} páginas encontradas:</p>`;
    matches.forEach(m => {
        const item = document.createElement('div');
        item.className = 'outline-item';
        item.style.flexDirection = 'column';
        item.style.gap = '4px';
        item.innerHTML = `<strong>Página ${m.pageNum}</strong><span style="font-size:0.78rem; color:#9ca3af;">...${m.snippet}...</span>`;
        item.onclick = () => goToPage(m.pageNum - 1);
        resultsDiv.appendChild(item);
    });
}

document.getElementById('pdfSearchBtn').onclick = searchInPDF;
document.getElementById('pdfSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchInPDF();
});

// ==========================================
// 10. ENLACES INTERNOS Y EXTERNOS DEL PDF ORIGINAL
// ==========================================
async function renderPageAnnotations(pageIndex) {
    const pageWrapper = document.querySelectorAll('.page-wrapper')[pageIndex];
    if (!pageWrapper || pageWrapper.dataset.linksLoaded === 'true') return;
    pageWrapper.dataset.linksLoaded = 'true';

    const page = await state.pdfDoc.getPage(pageIndex + 1);
    const annotations = await page.getAnnotations();
    const viewport = page.getViewport({ scale: 1 });

    annotations.forEach(ann => {
        if (ann.subtype !== 'Link') return;
        const [x1, y1, x2, y2] = ann.rect;
        const leftPct = (x1 / viewport.width) * 100;
        const topPct = ((viewport.height - y2) / viewport.height) * 100;
        const widthPct = ((x2 - x1) / viewport.width) * 100;
        const heightPct = ((y2 - y1) / viewport.height) * 100;

        const linkEl = document.createElement('div');
        linkEl.className = 'pdf-link-overlay';
        linkEl.style.left = `${leftPct}%`;
        linkEl.style.top = `${topPct}%`;
        linkEl.style.width = `${widthPct}%`;
        linkEl.style.height = `${heightPct}%`;

        linkEl.onclick = async (e) => {
            e.stopPropagation();
            if (ann.url) {
                window.open(ann.url, '_blank');
            } else if (ann.dest) {
                const dest = typeof ann.dest === 'string' ? await state.pdfDoc.getDestination(ann.dest) : ann.dest;
                if (dest) {
                    const targetIdx = await state.pdfDoc.getPageIndex(dest[0]);
                    goToPage(targetIdx);
                }
            }
        };
        pageWrapper.appendChild(linkEl);
    });
}

// ==========================================
// 11. EDITOR DE ZONAS INTERACTIVAS (HOTSPOTS)
// ==========================================
const toggleHotspotBtn = document.getElementById('toggleHotspotModeBtn');
toggleHotspotBtn.onclick = () => {
    state.hotspotEditMode = !state.hotspotEditMode;
    document.getElementById('bookStage').classList.toggle('hotspot-edit-active', state.hotspotEditMode);
    toggleHotspotBtn.style.background = state.hotspotEditMode ? '#ef4444' : '#374151';
    toggleHotspotBtn.innerHTML = state.hotspotEditMode
        ? `<i data-lucide="crosshair"></i> Modo Añadir Hotspot: ON (Clic en página)`
        : `<i data-lucide="mouse-pointer-click"></i> Modo Añadir Hotspot: OFF`;
    lucide.createIcons();
};

// Detectar clic sobre una página cuando el modo edición está activo
document.getElementById('flipbookContainer').addEventListener('click', (e) => {
    if (!state.hotspotEditMode) return;
    const pageWrapper = e.target.closest('.page-wrapper');
    if (!pageWrapper) return;

    e.stopPropagation();
    const allPages = Array.from(document.querySelectorAll('.page-wrapper'));
    const pageIndex = allPages.indexOf(pageWrapper);
    const rect = pageWrapper.getBoundingClientRect();

    const xPct = (((e.clientX - rect.left) / rect.width) * 100).toFixed(1);
    const yPct = (((e.clientY - rect.top) / rect.height) * 100).toFixed(1);

    openCreateHotspotModal(pageIndex, xPct, yPct);
}, true);

function openCreateHotspotModal(pageIndex, xPct, yPct) {
    const modal = document.getElementById('mediaModal');
    document.getElementById('mediaModalTitle').textContent = `Añadir Hotspot en Página ${pageIndex + 1}`;
    document.getElementById('mediaModalBody').innerHTML = `
        <div style="display:flex; flex-direction:column; gap:12px;">
            <label style="font-size:0.85rem;">Tipo de Contenido:</label>
            <select id="hsType" style="padding:8px; background:#1f2937; color:white; border:1px solid #374151; border-radius:6px;">
                <option value="youtube">Video de YouTube</option>
                <option value="link">Enlace Externo / Compra</option>
                <option value="note">Nota / Información Emergente</option>
            </select>
            <input type="text" id="hsTitle" placeholder="Título del botón (ej. Ver Video)" style="padding:8px; background:#1f2937; color:white; border:1px solid #374151; border-radius:6px;">
            <input type="text" id="hsContent" placeholder="URL de YouTube, Enlace o Texto de la nota" style="padding:8px; background:#1f2937; color:white; border:1px solid #374151; border-radius:6px;">
            <button id="saveHsBtn" class="primary-btn">Insertar en Página</button>
        </div>
    `;
    modal.style.display = 'flex';

    document.getElementById('saveHsBtn').onclick = () => {
        const type = document.getElementById('hsType').value;
        const title = document.getElementById('hsTitle').value.trim() || 'Ver más';
        const content = document.getElementById('hsContent').value.trim();
        if (!content) return alert('Ingresa una URL o texto.');

        const hs = { id: Date.now(), pageIndex, xPct, yPct, type, title, content };
        state.hotspots.push(hs);
        renderHotspotsOnPages();
        modal.style.display = 'none';
    };
}

function renderHotspotsOnPages() {
    document.querySelectorAll('.hotspot-pin').forEach(el => el.remove());
    const wrappers = document.querySelectorAll('.page-wrapper');

    state.hotspots.forEach(hs => {
        const pageEl = wrappers[hs.pageIndex];
        if (!pageEl) return;

        const pin = document.createElement('button');
        pin.className = 'hotspot-pin';
        pin.style.left = `${hs.xPct}%`;
        pin.style.top = `${hs.yPct}%`;
        const icon = hs.type === 'youtube' ? '▶' : (hs.type === 'link' ? '🔗' : 'ℹ️');
        pin.innerHTML = `${icon} ${hs.title}`;

        pin.onclick = (e) => {
            e.stopPropagation();
            if (state.hotspotEditMode) {
                if (confirm(`¿Eliminar el hotspot "${hs.title}"?`)) {
                    state.hotspots = state.hotspots.filter(item => item.id !== hs.id);
                    renderHotspotsOnPages();
                }
                return;
            }
            triggerHotspotAction(hs);
        };
        pageEl.appendChild(pin);
    });
}

function triggerHotspotAction(hs) {
    const modal = document.getElementById('mediaModal');
    document.getElementById('mediaModalTitle').textContent = hs.title;

    if (hs.type === 'link') {
        window.open(hs.content.startsWith('http') ? hs.content : 'https://' + hs.content, '_blank');
        return;
    } else if (hs.type === 'youtube') {
        const match = hs.content.match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
        const videoId = match ? match[1] : hs.content;
        document.getElementById('mediaModalBody').innerHTML = `
            <div style="position:relative; padding-bottom:56.25%; height:0; overflow:hidden; border-radius:8px;">
                <iframe src="https://youtube.com{videoId}?autoplay=1" style="position:absolute; top:0; left:0; width:100%; height:100%; border:0;" allowfullscreen></iframe>
            </div>`;
    } else {
        document.getElementById('mediaModalBody').innerHTML = `<p style="line-height:1.6; color:#e5e7eb; font-size:0.95rem;">${hs.content}</p>`;
    }
    modal.style.display = 'flex';
}

document.getElementById('closeMediaModalBtn').onclick = () => {
    document.getElementById('mediaModalBody').innerHTML = '';
    document.getElementById('mediaModal').style.display = 'none';
};

// ==========================================
// 12. MODO LECTURA PURA (TEXTO REFLOW)
// ==========================================
let readerFontSize = 18;

async function openReaderMode() {
    if (!state.pdfDoc || !state.pageFlip) return alert('Primero sube un libro PDF.');
    const pageIndex = state.pageFlip.getCurrentPageIndex();
    const pageNum = pageIndex + 1;

    document.getElementById('readerPageLabel').textContent = `Lectura Pura - Página ${pageNum}`;
    const bodyEl = document.getElementById('readerTextBody');
    bodyEl.textContent = 'Extrayendo texto limpio...';
    document.getElementById('readerModal').style.display = 'flex';

    if (!state.textCache[pageNum]) {
        const page = await state.pdfDoc.getPage(pageNum);
        const content = await page.getTextContent();
        state.textCache[pageNum] = content.items.map(i => i.str).join(' ');
    }

    const cleanText = state.textCache[pageNum].trim();
    bodyEl.textContent = cleanText.length > 0
        ? cleanText
        : '(Esta página contiene únicamente imágenes o gráficos sin texto seleccionable).';
}

document.getElementById('readerModeBtn').onclick = openReaderMode;
document.getElementById('closeReaderBtn').onclick = () => document.getElementById('readerModal').style.display = 'none';

document.getElementById('fontUpBtn').onclick = () => {
    readerFontSize = Math.min(readerFontSize + 2, 30);
    document.getElementById('readerTextBody').style.fontSize = `${readerFontSize}px`;
};
document.getElementById('fontDownBtn').onclick = () => {
    readerFontSize = Math.max(readerFontSize - 2, 13);
    document.getElementById('readerTextBody').style.fontSize = `${readerFontSize}px`;
};
document.getElementById('themeDarkBtn').onclick = () => {
    document.getElementById('readerBox').className = 'reader-box theme-dark';
};
document.getElementById('themeSepiaBtn').onclick = () => {
    document.getElementById('readerBox').className = 'reader-box theme-sepia';
};

// ==========================================
// 13. MARCADORES PERSONALES Y NOTAS ADHESIVAS
// ==========================================
state.bookmarks = JSON.parse(localStorage.getItem('flipbook_bookmarks') || '[]');

document.getElementById('bookmarkBtn').onclick = () => {
    if (!state.pageFlip) return;
    const pageNum = state.pageFlip.getCurrentPageIndex() + 1;
    const note = prompt(`Guardar marcador en Página ${pageNum}.\nEscribe una nota adhesiva rápida (opcional):`, '');
    if (note === null) return; // Usuario canceló

    const bookTitle = document.getElementById('fileNameDisplay').textContent || 'Libro';
    state.bookmarks.push({ id: Date.now(), bookTitle, pageNum, note: note.trim() || 'Página marcada' });
    localStorage.setItem('flipbook_bookmarks', JSON.stringify(state.bookmarks));
    renderBookmarksList();
    alert(`🔖 Página ${pageNum} guardada en la pestaña "Notas" del Índice.`);
};

function renderBookmarksList() {
    const listEl = document.getElementById('tocBookmarksList');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (state.bookmarks.length === 0) {
        listEl.innerHTML = '<p style="color:#9ca3af; font-size:0.82rem; text-align:center; margin-top:16px;">Aún no tienes páginas marcadas. Usa el icono de marcador abajo.</p>';
        return;
    }

    state.bookmarks.forEach(bm => {
        const item = document.createElement('div');
        item.className = 'outline-item';
        item.style.flexDirection = 'column';
        item.style.gap = '4px';
        item.innerHTML = `
            <div style="display:flex; justify-content:space-between; width:100%;">
                <strong>🔖 Página ${bm.pageNum}</strong>
                <span data-del="${bm.id}" style="color:#ef4444; font-size:0.75rem; cursor:pointer;">Eliminar</span>
            </div>
            <span style="font-size:0.8rem; color:#d1d5db;">${bm.note}</span>
        `;
        item.onclick = (e) => {
            if (e.target.dataset.del) {
                state.bookmarks = state.bookmarks.filter(b => b.id !== bm.id);
                localStorage.setItem('flipbook_bookmarks', JSON.stringify(state.bookmarks));
                renderBookmarksList();
                return;
            }
            goToPage(bm.pageNum - 1);
        };
        listEl.appendChild(item);
    });
}
renderBookmarksList();

// ==========================================
// 14. ATAJOS DE TECLADO Y GESTOS TÁCTILES (PINCH-TO-ZOOM)
// ==========================================
document.addEventListener('keydown', (e) => {
    // Evitar disparar atajos si el usuario está escribiendo en un input
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;

    if (e.code === 'Space') {
        e.preventDefault();
        document.getElementById('autoPlayBtn').click();
    } else if (e.key.toLowerCase() === 'f') {
        document.getElementById('fullscreenBtn').click();
    } else if (e.key.toLowerCase() === 'l') {
        openReaderMode();
    } else if (e.key === 'Escape') {
        document.getElementById('readerModal').style.display = 'none';
        document.getElementById('mediaModal').style.display = 'none';
        document.getElementById('tocDrawer').classList.remove('open');
    }
});

// Soporte fluido Pinch-to-Zoom (pellizcar con dos dedos en pantallas táctiles)
let initialPinchDist = null;
let initialZoom = 1;
const bookStageEl = document.getElementById('bookStage');

bookStageEl.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
        initialPinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
        );
        initialZoom = state.zoomLevel;
    }
}, { passive: true });

bookStageEl.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && initialPinchDist) {
        e.preventDefault();
        const currentDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
        );
        const scaleFactor = currentDist / initialPinchDist;
        updateZoom(initialZoom * scaleFactor);
    }
}, { passive: false });

bookStageEl.addEventListener('touchend', () => {
    initialPinchDist = null;
});
