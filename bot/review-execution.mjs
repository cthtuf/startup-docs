import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();

export function withReviewSignal(signal, run) {
  return scope.run(signal, run);
}

export function reviewSignal() {
  return scope.getStore();
}
