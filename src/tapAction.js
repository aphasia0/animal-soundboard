// Attivazione al primo contatto, non al rilascio.
//
// L'app è bloccata sul viewport e pensata per bambini: un tap deve bastare
// anche se il dito si muove di qualche pixel o resta a contatto per poco.
// `pointerdown` scatta subito, il `click` rimane solo per tastiera e screen
// reader (che non generano eventi pointer).

export function tap(node, handler) {
  let pointerAt = 0;

  function isNestedControl(target) {
    if (!(target instanceof Element) || target === node) return false;
    const control = target.closest('button, a, input, select, textarea, [role="button"]');
    return Boolean(control) && control !== node;
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (isNestedControl(event.target)) return;
    // Evita il click successivo (e i click "fantasma" sulla schermata nuove).
    event.preventDefault();
    pointerAt = Date.now();
    // Feedback visivo immediato anche senza :active (annullato da preventDefault).
    node.classList.add('tap-pressed');
    setTimeout(() => node.classList.remove('tap-pressed'), 170);
    handler(event);
  }

  function onClick(event) {
    if (Date.now() - pointerAt < 900) return;
    if (isNestedControl(event.target)) return;
    handler(event);
  }

  node.addEventListener('pointerdown', onPointerDown);
  node.addEventListener('click', onClick);

  return {
    update(next) {
      handler = next;
    },
    destroy() {
      node.removeEventListener('pointerdown', onPointerDown);
      node.removeEventListener('click', onClick);
    },
  };
}
