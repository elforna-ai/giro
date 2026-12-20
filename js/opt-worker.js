import { optimize } from './optimizer.js';

self.onmessage = e => {
  try {
    self.postMessage({ ok: true, result: optimize(e.data) });
  } catch (err) {
    self.postMessage({ ok: false, error: String(err && err.message || err) });
  }
};
