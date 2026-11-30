// The one script in a mail message's frame (src/apps/mail/mail/MessageBody.tsx).
// The message is shown in a sandboxed frame of its own origin, so its
// pictures, fonts and styles are decoded in a process that holds none of
// Mail's powers, and Mail can't reach into it: this tells Mail how tall the
// message is, and which link was clicked, and nothing else. The message's
// own scripts never run (its CSP allows only this file).
(function () {
  var last = 0;
  function measure() {
    var root = document.documentElement;
    var height = Math.max(root ? root.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
    if (height === last) return;
    last = height;
    parent.postMessage({ type: 'din-mail-height', height: height }, '*');
  }
  measure();
  addEventListener('load', measure);
  // A picture or a font coming in changes the height.
  document.addEventListener('load', measure, true);
  if (document.documentElement) new ResizeObserver(measure).observe(document.documentElement);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (href.charAt(0) === '#') return;
    e.preventDefault();
    parent.postMessage({ type: 'din-mail-link', href: href }, '*');
  }, true);
})();
