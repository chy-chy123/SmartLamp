/* Minimal standalone Binary/ASCII STL loader for Three.js r128+ (zero external CDN) */
(function () {
  "use strict";
  if (typeof THREE === "undefined") return;

  function ensureString(buffer) {
    if (typeof buffer === "string") return buffer;
    return new TextDecoder("utf-8").decode(new Uint8Array(buffer));
  }

  function isBinary(buffer) {
    const reader = new DataView(buffer);
    const faceSize = (32 / 8) * 3 + (32 / 8) * 3 * 3 + 16 / 8;
    const nFaces = reader.getUint32(80, true);
    const expect = 80 + 32 / 8 + nFaces * faceSize;
    if (expect === reader.byteLength) return true;
    const solid = [115, 111, 108, 105, 100];
    for (let i = 0; i < 5; i += 1) {
      if (reader.getUint8(i) !== solid[i]) return true;
    }
    return false;
  }

  function parseBinary(buffer) {
    const reader = new DataView(buffer);
    const faces = reader.getUint32(80, true);
    const vertices = new Float32Array(faces * 9);
    const normals = new Float32Array(faces * 9);
    const dataOffset = 84;
    const faceLength = 50;
    for (let face = 0; face < faces; face += 1) {
      const start = dataOffset + face * faceLength;
      const nx = reader.getFloat32(start, true);
      const ny = reader.getFloat32(start + 4, true);
      const nz = reader.getFloat32(start + 8, true);
      for (let i = 1; i <= 3; i += 1) {
        const vStart = start + i * 12;
        const offset = face * 9 + (i - 1) * 3;
        vertices[offset] = reader.getFloat32(vStart, true);
        vertices[offset + 1] = reader.getFloat32(vStart + 4, true);
        vertices[offset + 2] = reader.getFloat32(vStart + 8, true);
        normals[offset] = nx;
        normals[offset + 1] = ny;
        normals[offset + 2] = nz;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    return geometry;
  }

  function parseASCII(text) {
    const vertices = [];
    const normals = [];
    const facetRe = /facet([\s\S]*?)endfacet/g;
    const normalRe = /normal[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)/;
    const vertexRe = /vertex[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)[\s]+([\-+]?\d*\.?\d+(?:[eE][\-+]?\d+)?)/g;
    let facetMatch;
    while ((facetMatch = facetRe.exec(text)) !== null) {
      const block = facetMatch[1];
      const nMatch = normalRe.exec(block);
      const nx = nMatch ? parseFloat(nMatch[1]) : 0;
      const ny = nMatch ? parseFloat(nMatch[2]) : 0;
      const nz = nMatch ? parseFloat(nMatch[3]) : 1;
      let vMatch;
      while ((vMatch = vertexRe.exec(block)) !== null) {
        vertices.push(parseFloat(vMatch[1]), parseFloat(vMatch[2]), parseFloat(vMatch[3]));
        normals.push(nx, ny, nz);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    return geometry;
  }

  THREE.STLLoader = function STLLoader() {};
  THREE.STLLoader.prototype.parse = function (data) {
    const geom = data instanceof ArrayBuffer && isBinary(data)
      ? parseBinary(data)
      : parseASCII(ensureString(data));
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    return geom;
  };
  THREE.STLLoader.prototype.load = function (url, onLoad, onError) {
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buf) => onLoad(this.parse(buf)))
      .catch((err) => {
        if (onError) onError(err);
      });
  };
})();
