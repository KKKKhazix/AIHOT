// React Router starts decoding its server handoff before the client modules load.
// Older WebKit builds have TransformStream and TextEncoder, but no TextEncoderStream.
export const TEXT_ENCODER_STREAM_BOOT_SCRIPT = `
(function () {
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
