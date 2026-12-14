declare module "ffprobe-static" {
  const ffprobeStatic: { path: string };
  export default ffprobeStatic;
}

declare module "archiver" {
  import type { Readable, Writable } from "stream";
  export class ZipArchive {
    constructor(options?: { zlib?: { level?: number } });
    pipe(dest: Writable): Writable;
    append(source: Readable | Buffer | string, data: { name: string }): this;
    finalize(): Promise<void>;
    destroy(err?: Error): void;
  }
}
