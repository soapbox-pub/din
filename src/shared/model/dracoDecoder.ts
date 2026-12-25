import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import wrapperUrl from 'three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js?url';
import wasmUrl from 'three/examples/jsm/libs/draco/gltf/draco_decoder.wasm?url';

/**
 * Draco-compressed meshes (glTF's KHR_draco_mesh_compression), decoded on
 * the page's own thread. three's DRACOLoader decodes in workers it makes from
 * blob: URLs, which the file viewer's frame doesn't allow (an opaque origin
 * whose CSP gives scripts only din:), so this loads three's decoder from the
 * build as a script and its WebAssembly as bytes, and decodes in place, as
 * the frame does pdf.js's worker. The decoding is three's worker's
 * (DRACOLoader.js), ported.
 */

/** What of Draco's Emscripten module this uses. */
interface DracoModule {
  Decoder: new () => DracoDecoder;
  Mesh: new () => DracoGeometry;
  PointCloud: new () => DracoGeometry;
  TRIANGULAR_MESH: number;
  POINT_CLOUD: number;
  DT_FLOAT32: number;
  DT_INT8: number;
  DT_INT16: number;
  DT_INT32: number;
  DT_UINT8: number;
  DT_UINT16: number;
  DT_UINT32: number;
  HEAPF32: Float32Array<ArrayBuffer>;
  _malloc: (bytes: number) => number;
  _free: (ptr: number) => void;
  destroy: (object: unknown) => void;
}
interface DracoGeometry {
  ptr: number;
  num_points: () => number;
  num_faces: () => number;
}
interface DracoAttribute {
  num_components: () => number;
}
interface DracoDecoder {
  GetEncodedGeometryType: (array: Int8Array) => number;
  DecodeArrayToMesh: (array: Int8Array, length: number, geometry: DracoGeometry) => DracoStatus;
  DecodeArrayToPointCloud: (array: Int8Array, length: number, geometry: DracoGeometry) => DracoStatus;
  GetAttributeByUniqueId: (geometry: DracoGeometry, id: number) => DracoAttribute;
  GetTrianglesUInt32Array: (geometry: DracoGeometry, bytes: number, ptr: number) => void;
  GetAttributeDataArrayForAllPoints: (geometry: DracoGeometry, attribute: DracoAttribute, type: number, bytes: number, ptr: number) => void;
}
interface DracoStatus {
  ok: () => boolean;
  error_msg: () => string;
}
type DracoFactory = (config: { wasmBinary: ArrayBuffer; onModuleLoaded: (draco: DracoModule) => void }) => void;

type TypedArrayClass =
  | Float32ArrayConstructor | Int8ArrayConstructor | Int16ArrayConstructor | Int32ArrayConstructor
  | Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor;

const TYPED_ARRAYS: Record<string, TypedArrayClass> = {
  Float32Array, Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array,
};

let modulePending: Promise<DracoModule> | undefined;

/** Draco's decoder, loaded once per page. */
function loadDraco(): Promise<DracoModule> {
  modulePending ??= (async () => {
    const [wasmBinary] = await Promise.all([
      fetch(wasmUrl).then((response) => {
        if (!response.ok) throw new Error(`Draco decoder: ${response.status}`);
        return response.arrayBuffer();
      }),
      new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = wrapperUrl;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Draco decoder failed to load'));
        document.head.append(script);
      }),
    ]);
    const factory = (globalThis as { DracoDecoderModule?: DracoFactory }).DracoDecoderModule;
    if (!factory) throw new Error('Draco decoder failed to load');
    // The module is promise-like; take it from the callback so awaiting it doesn't loop.
    return new Promise<DracoModule>((resolve) => factory({ wasmBinary, onModuleLoaded: resolve }));
  })();
  modulePending.catch(() => { modulePending = undefined; });
  return modulePending;
}

function dataType(draco: DracoModule, type: TypedArrayClass): number {
  switch (type) {
    case Float32Array: return draco.DT_FLOAT32;
    case Int8Array: return draco.DT_INT8;
    case Int16Array: return draco.DT_INT16;
    case Int32Array: return draco.DT_INT32;
    case Uint8Array: return draco.DT_UINT8;
    case Uint16Array: return draco.DT_UINT16;
    default: return draco.DT_UINT32;
  }
}

function decodeAttribute(
  draco: DracoModule,
  decoder: DracoDecoder,
  geometry: DracoGeometry,
  attribute: DracoAttribute,
  Type: TypedArrayClass,
): THREE.BufferAttribute | THREE.InterleavedBufferAttribute {
  const count = geometry.num_points();
  const itemSize = attribute.num_components();
  // glTF aligns each vertex's data to 4 bytes.
  const srcBytes = itemSize * Type.BYTES_PER_ELEMENT;
  const dstStride = Math.ceil(srcBytes / 4) * 4 / Type.BYTES_PER_ELEMENT;
  const ptr = draco._malloc(count * srcBytes);
  try {
    decoder.GetAttributeDataArrayForAllPoints(geometry, attribute, dataType(draco, Type), count * srcBytes, ptr);
    const src = new Type(draco.HEAPF32.buffer, ptr, count * itemSize);
    if (dstStride === itemSize) return new THREE.BufferAttribute(src.slice(), itemSize);
    const dst = new Type(count * dstStride);
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < itemSize; j++) dst[i * dstStride + j] = src[i * itemSize + j]!;
    }
    return new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(dst, dstStride), itemSize, 0);
  } finally {
    draco._free(ptr);
  }
}

/** Decode a Draco buffer whose attributes are named by their unique ids, as glTF's are. */
function decode(
  draco: DracoModule,
  buffer: ArrayBuffer,
  attributeIds: Record<string, number>,
  attributeTypes: Record<string, string>,
): THREE.BufferGeometry {
  const decoder = new draco.Decoder();
  const array = new Int8Array(buffer);
  const type = decoder.GetEncodedGeometryType(array);
  let dracoGeometry: DracoGeometry | undefined;
  try {
    let status: DracoStatus;
    if (type === draco.TRIANGULAR_MESH) {
      dracoGeometry = new draco.Mesh();
      status = decoder.DecodeArrayToMesh(array, array.byteLength, dracoGeometry);
    } else if (type === draco.POINT_CLOUD) {
      dracoGeometry = new draco.PointCloud();
      status = decoder.DecodeArrayToPointCloud(array, array.byteLength, dracoGeometry);
    } else {
      throw new Error('Draco: unexpected geometry type');
    }
    if (!status.ok() || dracoGeometry.ptr === 0) throw new Error(`Draco: decoding failed: ${status.error_msg()}`);

    const geometry = new THREE.BufferGeometry();
    for (const [name, id] of Object.entries(attributeIds)) {
      const Type = TYPED_ARRAYS[attributeTypes[name] ?? 'Float32Array'] ?? Float32Array;
      const attribute = decoder.GetAttributeByUniqueId(dracoGeometry, id);
      geometry.setAttribute(name, decodeAttribute(draco, decoder, dracoGeometry, attribute, Type));
    }
    if (type === draco.TRIANGULAR_MESH) {
      const count = dracoGeometry.num_faces() * 3;
      const ptr = draco._malloc(count * 4);
      try {
        decoder.GetTrianglesUInt32Array(dracoGeometry, count * 4, ptr);
        geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(draco.HEAPF32.buffer, ptr, count).slice(), 1));
      } finally {
        draco._free(ptr);
      }
    }
    return geometry;
  } finally {
    if (dracoGeometry) draco.destroy(dracoGeometry);
    draco.destroy(decoder);
  }
}

/**
 * A DRACOLoader for GLTFLoader.setDRACOLoader that decodes on this thread.
 * Only glTF's use of it (decodeDracoFile, with attribute ids) is supported.
 */
export class InPlaceDracoLoader extends DRACOLoader {
  override preload(): this {
    loadDraco().catch(() => {});
    return this;
  }

  /** What GLTFLoader calls for each compressed primitive. */
  decodeDracoFile(
    buffer: ArrayBuffer,
    callback: (geometry: THREE.BufferGeometry) => void,
    attributeIds: Record<string, number> | null,
    attributeTypes: Record<string, string> | null,
    _vertexColorSpace?: string,
    onError: (error: unknown) => void = () => {},
  ): Promise<void> {
    if (!attributeIds) {
      onError(new Error('Draco: only glTF meshes are supported'));
      return Promise.resolve();
    }
    return loadDraco()
      .then((draco) => callback(decode(draco, buffer, attributeIds, attributeTypes ?? {})))
      .catch(onError);
  }

  override dispose(): this {
    return this;
  }
}
