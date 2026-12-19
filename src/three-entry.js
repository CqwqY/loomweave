import * as THREE_NS from 'three';
// esbuild's IIFE output with globalName="THREE" wraps module exports in a
// namespace object. Assign the namespace itself to the global so that
// `THREE.WebGLRenderer`, `THREE.Scene` etc. are top-level constructors.
globalThis.THREE = THREE_NS;
