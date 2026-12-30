// React Router starts decoding its server handoff before the client modules load.
// Firefox 100–101 have native readable streams (including fetch bodies), but
// neither pipeThrough nor TransformStream. Load the same-origin classic script
// synchronously on those browsers, before React Router's inline handoff runs.
export function streamsLoaderScript(url: string) {
  return `if (typeof ReadableStream !== "undefined" && typeof TransformStream === "undefined") document.write('<script id="aihot-streams-ponyfill" src="' + ${JSON.stringify(url)} + '"><\\/script>');`;
}

// Bridge the native streams used by fetch to the ponyfill's transform streams.
// Older WebKit and Firefox 102–104 only need the text encoder.
export const TEXT_ENCODER_STREAM_BOOT_SCRIPT = `
(function () {
  if (typeof TransformStream === "undefined" && window.WebStreamsPolyfill) {
    const streams = window.WebStreamsPolyfill;
    window.TransformStream = streams.TransformStream;
    ReadableStream.prototype.pipeThrough = function (transform, options) {
      return streams.ReadableStream.from(this).pipeThrough(transform, options);
    };
    const script = document.getElementById("aihot-streams-ponyfill");
    if (script) script.remove();
    delete window.WebStreamsPolyfill;
  }
  if (typeof TextEncoderStream !== "undefined" || typeof TransformStream === "undefined") return;
  window.TextEncoderStream = class extends TransformStream {
    constructor() {
      const encoder = new TextEncoder();
      let pending = "";
      super({
        transform(chunk, controller) {
          let text = pending + String(chunk);
          pending = "";
          const last = text.charCodeAt(text.length - 1);
          if (last >= 0xd800 && last <= 0xdbff) {
            pending = text.slice(-1);
            text = text.slice(0, -1);
          }
          if (text) controller.enqueue(encoder.encode(text));
        },
        flush(controller) {
          if (pending) controller.enqueue(encoder.encode(pending));
        }
      });
    }
    get encoding() { return "utf-8"; }
  };
})();
`;
