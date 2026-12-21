/**
 * ESM variant of `node-webcodecs/mediabunny`. Must import `mediabunny` with
 * the same loader as the application, or the transformer registers into a
 * different module instance (CJS/ESM dual-package hazard).
 */
import './dist/register.js';
import * as mediabunny from 'mediabunny';
import { bindExactSink } from './dist/exact.js';
import { registerTransform } from './dist/transform.js';

registerTransform(mediabunny);

export const exactSink = bindExactSink(mediabunny);
