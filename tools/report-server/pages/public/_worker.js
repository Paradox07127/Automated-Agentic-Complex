// Hands every request to the receiver (../../src/worker.ts), whose rate limit goes by the CF-Connecting-IP it carries.
export default { fetch: (request, env) => env.RECEIVER.fetch(request) };
