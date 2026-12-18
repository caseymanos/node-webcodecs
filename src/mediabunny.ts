/**
 * One-line Mediabunny integration:
 *
 *   require('node-webcodecs/mediabunny');
 *   // or: import 'node-webcodecs/mediabunny';
 *
 * Installs the WebCodecs globals (see ./register) and registers a
 * VideoSample transformer so Mediabunny's resize paths (e.g. Conversion
 * with width/height) work in Node without a canvas.
 *
 * Requires `mediabunny` to be installed alongside this package.
 */
import './register';
import { bindExactSink } from './exact';
import { registerTransform } from './transform';

// Mediabunny is an optional peer.
registerTransform(require('mediabunny'));

export const exactSink = bindExactSink(require('mediabunny'));
