// Minimal node:test reporter: one JSON document with every test's outcome.
// node:test reports the file where `it()` was called (tests/helpers/harness.js for every test), so
// the owning file is recovered from the enclosing describe() name, which suite() sets to the file
// name. Events of one file arrive in order (the built-in junit reporter relies on the same thing).
export default async function* jsonReporter(source) {
  const results = [];
  let suite = null;
  for await (const event of source) {
    const d = event.data;
    if (event.type === 'test:start' && d.nesting === 0) suite = d.name;
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if (d.details?.type === 'suite') continue;
    const err = d.details?.error;
    results.push({
      file: d.nesting === 0 ? null : suite,
      name: d.name,
      passed: event.type === 'test:pass',
      duration_ms: d.details?.duration_ms ?? null,
      error: err ? String(err.cause?.message ?? err.message).split('\n').slice(0, 6).join('\n') : null,
    });
  }
  yield JSON.stringify(results, null, 2) + '\n';
}
