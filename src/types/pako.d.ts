// The part of pako 1.x's streaming inflater that commit-bundle.ts uses to find
// where each object's zlib stream ends inside a packfile, with a size cap.
declare module "pako" {
  export class Inflate {
    constructor(options?: { chunkSize?: number });
    push(data: Uint8Array, mode?: boolean | number): boolean;
    onData(chunk: Uint8Array): void;
    onEnd(status: number): void;
    err: number;
    msg: string;
    ended: boolean;
    strm: { avail_in: number };
  }
}
