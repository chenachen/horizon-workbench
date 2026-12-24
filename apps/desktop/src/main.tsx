import { createRoot } from 'react-dom/client';
import App from './App';
import { nativeAvailable } from './bridge';
import './styles.css';

// A base-select picker gives focus to its option. Let Escape dismiss just
// that picker before the enclosing dialog or drawer handles the next Escape.
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && event.target instanceof HTMLOptionElement) event.stopPropagation();
}, true);

if (nativeAvailable()) {
  document.addEventListener('contextmenu', event => {
    if (event.defaultPrevented) return;
    const target = event.target;
    // Keep native editing actions in text fields. xterm focuses its helper
    // textarea on right-click so the terminal can use the same clipboard menu.
    if (target instanceof HTMLTextAreaElement && !target.disabled) return;
    if (target instanceof HTMLInputElement && !target.disabled &&
        ['text', 'search', 'password', 'email', 'url', 'tel', 'number'].includes(target.type)) return;
    if (target instanceof Element && target.closest('.xterm-screen')) return;
    event.preventDefault();
  });
}

createRoot(document.getElementById('root')!).render(<App />);
