// PDF Studio — encodage d'images. On évite canvas.toBlob et convertToBlob : le navigateur
// attend que la fenêtre soit inactive pour les exécuter, soit 1 à 7 secondes par image.

// type : 'image/png' ou 'image/jpeg'
export function encodeCanvas(canvas, type, quality) {
  const url = canvas.toDataURL(type, quality);
  if (!url.startsWith(`data:${type}`)) throw new Error('Image trop grande pour être encodée.');
  return Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0));
}

// BMP 32 bits, sans compression : instantané, pour les échanges internes
export function canvasToBmp(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
  const out = new Uint8Array(54 + data.length);
  const head = new DataView(out.buffer);
  out.set([0x42, 0x4d]); // « BM »
  head.setUint32(2, out.length, true);
  head.setUint32(10, 54, true);      // début des pixels
  head.setUint32(14, 40, true);      // taille de l'en-tête
  head.setInt32(18, width, true);
  head.setInt32(22, -height, true);  // négatif : première ligne en haut
  head.setUint16(26, 1, true);
  head.setUint16(28, 32, true);
  head.setUint32(34, data.length, true);
  for (let i = 0, o = 54; i < data.length; i += 4, o += 4) { // RVBA -> BVRA
    out[o] = data[i + 2];
    out[o + 1] = data[i + 1];
    out[o + 2] = data[i];
    out[o + 3] = 255;
  }
  return out;
}
