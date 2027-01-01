/** Node 22 test-only resolver for this project's NodeNext `.js` -> `.ts` imports. */
const httpErrorShim = new URL('./http-error-test-shim.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('/lib/errors.js') || specifier === '../lib/errors.js' || specifier === './errors.js') {
    return { url: httpErrorShim, shortCircuit: true };
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    try {
      return await nextResolve(specifier.slice(0, -3) + '.ts', context);
    } catch {
      // Keep normal JS resolution for dependencies that really ship JavaScript.
    }
  }
  return nextResolve(specifier, context);
}
