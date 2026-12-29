import { getResume } from '@/src/storage/resume';
import '@/src/ui/denim-espresso.css';
import './style.css';

const status = document.querySelector<HTMLParagraphElement>('#status')!;
const frame = document.querySelector<HTMLIFrameElement>('#pdf')!;
const download = document.querySelector<HTMLAnchorElement>('#download')!;
const version = new URLSearchParams(location.search).get('version');

void getResume().then(resume => {
  if (!resume || (version && resume.version !== version)) {
    status.textContent = 'This resume version is unavailable. Open the current PDF from My Profile.';
    return;
  }
  const url = URL.createObjectURL(resume.pdf);
  frame.src = url;
  frame.hidden = false;
  download.href = url;
  download.download = resume.filename;
  download.hidden = false;
  status.hidden = true;
  window.addEventListener('pagehide', event => {
    if (!event.persisted) URL.revokeObjectURL(url);
  });
}).catch(() => {
  status.textContent = 'Could not read the locally stored PDF. Reopen it from My Profile.';
});
