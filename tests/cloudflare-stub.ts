// Node stand-ins for the Workers runtime modules the `agents` package imports.
// Tests never run a Durable Object; they only need the imports to load.
export class DurableObject {}
export class WorkerEntrypoint {}
export class RpcTarget {}
export class EmailMessage {}
export const env = {};
export const waitUntil = () => {};
