import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

export function getQuickJS() {
  return newQuickJSWASMModuleFromVariant(variant);
}
