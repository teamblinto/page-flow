// A custom section the template lint must reject: one use of every banned network and eval API.
export default function X() {
  void fetch('/api');
  void window.fetch('/api');
  void new XMLHttpRequest();
  void new WebSocket('wss://example.com');
  void eval('1');
  void new Function('return 1');
  void import('https://example.com/x.js');
  return null;
}
