import { h, modal, toast } from '../lib/dom.js';
import { StageStream } from '../services/stageStream.js';

const HLS_RE = /\.m3u8(\?|#|$)/i;

/** Modal to choose what plays: Tab/Screen stream, direct URL, local file, or Net11 sync. */
export function openSourcePicker({ current } = {}) {
  return modal((close) => {
    let tab = current?.type === 'file' ? 'file' : current?.type === 'net11' ? 'net11' : current?.type === 'video' || current?.type === 'hls' ? 'url' : 'stream';

    const streamTitle = h('input', { class: 'input', placeholder: 'e.g. One Piece (Net11)', maxlength: 120, value: current?.type === 'stream' ? current.title : '' });
    const url = h('input', { class: 'input', placeholder: 'https://…/movie.mp4  or  https://…/stream.m3u8', value: current?.type === 'video' || current?.type === 'hls' ? current.url : '', spellcheck: 'false' });
    const urlTitle = h('input', { class: 'input', placeholder: 'Title (optional)', maxlength: 120 });
    const file = h('input', { type: 'file', accept: 'video/*,.mkv', class: 'input' });
    const n11Url = h('input', { class: 'input', placeholder: 'https://net11.cc/… (optional link to the title)', value: current?.type === 'net11' ? current.url : '' });
    const n11Title = h('input', { class: 'input', placeholder: 'Title, e.g. “Movie night: Dune”', maxlength: 120, value: current?.type === 'net11' ? current.title : '' });
    const err = h('div', { class: 'error-text' });
    const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Load for everyone');

    const panels = {
      stream: h('div', { class: 'field-stack' },
        h('div', { class: 'field' }, h('label', {}, 'What are you streaming? (optional)'), streamTitle,
          h('span', { class: 'hint' }, 'Play Net11 / NetMirror (or any site/app) in a tab, pick it in the browser popup, and check “Also share tab audio”. Everyone watches right here inside this Watch Party — friends don’t need another tab or separate Net11 links.')),
        !StageStream.supported ? h('div', { class: 'error-text' }, 'Tab/screen sharing requires a desktop browser on HTTPS or localhost.') : null),
      url: h('div', { class: 'field-stack' },
        h('div', { class: 'field' }, h('label', {}, 'Video link'), url,
          h('span', { class: 'hint' }, 'Direct MP4/WebM or HLS (.m3u8) link. The host serving it must allow playback from other sites.')),
        h('div', { class: 'field' }, h('label', {}, 'Title'), urlTitle)),
      file: h('div', { class: 'field-stack' },
        h('div', { class: 'field' }, h('label', {}, 'Video file'), file,
          h('span', { class: 'hint' }, 'The file stays on your device. Everyone picks the same file; playback is kept in sync.'))),
      net11: h('div', { class: 'field-stack' },
        h('div', { class: 'field' }, h('label', {}, 'Net11 title'), n11Title),
        h('div', { class: 'field' }, h('label', {}, 'Net11 link'), n11Url,
          h('span', { class: 'hint' }, 'Syncs each person’s own Net11 tab via a companion userscript. If you want everyone to watch inside this site instead, use “Tab / Screen”.'))),
    };

    const tabs = h('div', { class: 'seg' });
    const draw = () => {
      tabs.replaceChildren(...[['stream', 'Tab / Screen'], ['url', 'Video link'], ['file', 'Local file'], ['net11', 'Net11']].map(([k, label]) =>
        h('button', { type: 'button', class: k === tab ? 'on' : '', onclick: () => { tab = k; err.textContent = ''; draw(); } }, label)));
      for (const [k, el] of Object.entries(panels)) el.hidden = k !== tab;
      submitBtn.textContent = tab === 'stream' ? 'Pick tab & start streaming' : 'Load for everyone';
    };
    draw();

    const form = h('form', {
      style: 'display:grid;gap:16px',
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        if (tab === 'stream') {
          try {
            submitBtn.disabled = true;
            const stream = await StageStream.capture();
            const label = stream.getVideoTracks()[0]?.label || '';
            return close({
              source: { type: 'stream', url: '', title: streamTitle.value.trim() || label || 'Live tab stream' },
              stream,
            });
          } catch (ex) {
            submitBtn.disabled = false;
            err.textContent = ex?.name === 'NotAllowedError' || ex?.name === 'AbortError'
              ? 'Sharing cancelled — choose a browser tab or window and enable tab audio.'
              : (ex?.message || 'Could not start tab sharing.');
            return;
          }
        }
        if (tab === 'url') {
          let u;
          try { u = new URL(url.value.trim()); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { return (err.textContent = 'Enter a valid http(s) link.'); }
          if (location.protocol === 'https:' && u.protocol === 'http:') toast('This http link may be blocked on an https page.', 'error', 5000);
          return close({ source: { type: HLS_RE.test(u.pathname + u.search) ? 'hls' : 'video', url: u.toString(), title: urlTitle.value.trim() || decodeURIComponent(u.pathname.split('/').pop() || u.hostname) } });
        }
        if (tab === 'file') {
          const f = file.files[0];
          if (!f) return (err.textContent = 'Choose a video file.');
          return close({ source: { type: 'file', url: '', title: f.name }, file: f });
        }
        let link = n11Url.value.trim();
        if (link) {
          try { const u = new URL(link); if (!/(^|\.)net11\.cc$/i.test(u.hostname)) throw 0; link = u.toString(); } catch { return (err.textContent = 'The link must be on net11.cc (or leave it empty).'); }
        } else link = 'https://net11.cc/home';
        close({ source: { type: 'net11', url: link, title: n11Title.value.trim() || 'Net11 title' } });
      },
    }, tabs, panels.stream, panels.url, panels.file, panels.net11, err,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Cancel'), submitBtn));
    return [h('h2', {}, 'What are we watching?'), form];
  });
}
