// web-push 4 ships no type declarations. Declare the module so its literal
// import type-checks; webpush.ts validates the members it uses at runtime.
declare module 'web-push' {
  export function setVapidDetails(subject: string, publicKey: string, privateKey: string): void
  export function sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload?: string | Buffer | null,
  ): Promise<unknown>
}
