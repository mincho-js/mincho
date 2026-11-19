import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  recordCompilationDiagnostic,
  compilationDiagnosticsEnabled,
  measureCompilationPhaseSync
} from "./diagnostics.js";
import { getCompilationIoPool, type CompilationIoPool } from "./ioPool.js";

type Input = { digest: string | null; bytes?: Uint8Array; readError?: unknown };

type Reader = (file: string) => Promise<Uint8Array>;

type ReadFrame = ReturnType<typeof publicationInputs> & { parent?: ReadFrame };
function publicationInputs() {
  return {
    inputs: new Map<string, Promise<Input>>(),
    directories: new Set<string>(),
    consumed: new Map<string, Set<Input>>(),
    physical: new Map<string, Set<string | null>>(),
    resolutions: new Set<() => Promise<string[]>>(),
    revisions: new Set<{
      file: string;
      matches: () => Promise<boolean>;
      reason?: string;
    }>()
  };
}

/**
 * An input snapshot belongs to one build/request, never to a dev server's
 * lifetime. Content checks, including absent configuration files, are shared.
 */
export class CompilationInputs {
  private readonly publication: ReadFrame = publicationInputs();
  private readonly replayReads = new AsyncLocalStorage<ReadFrame>();
  private readonly configurations = new Map<string, readonly string[]>();
  private readonly packages = new WeakMap<Promise<Input>, Promise<boolean>>();
  private cancelled = false;
  private closed = false;

  private readonly reader: Reader;
  readonly hasCallerReader: boolean;

  get active(): boolean {
    return !this.closed;
  }

  close(): void {
    this.closed = true;
    this.publication.inputs.clear();
    this.publication.revisions.clear();
    this.publication.consumed.clear();
    this.publication.physical.clear();
    this.publication.resolutions.clear();
    this.replayReads.disable();
    this.configurations.clear();
    this.publication.directories.clear();
  }

  constructor(
    reader?: Reader,
    private readonly io: CompilationIoPool = getCompilationIoPool()
  ) {
    this.hasCallerReader = reader !== undefined;
    this.reader = reader ?? readFile;
  }

  cancel(): void {
    this.cancelled = true;
  }

  /** A rejected cache entry cannot make its old graph part of a fresh build. */
  async tryReplay<T>(operation: () => Promise<T | false>): Promise<T | false> {
    const parent = this.replayReads.getStore() ?? this.publication;
    const reads: ReadFrame = { ...publicationInputs(), parent };
    const result = await this.replayReads.run(reads, operation);
    if (result !== false) {
      for (const [file, pending] of reads.inputs) {
        if (!parent.inputs.has(file)) parent.inputs.set(file, pending);
      }
      for (const [file, consumed] of reads.consumed)
        for (const input of consumed) this.consume(parent, file, input);
      for (const directory of reads.directories)
        parent.directories.add(directory);
      for (const [file, digests] of reads.physical)
        for (const digest of digests) this.observePhysicalDigest(file, digest);
      for (const validate of reads.resolutions)
        parent.resolutions.add(validate);
      for (const revision of reads.revisions) parent.revisions.add(revision);
    }
    return result;
  }

  private consume(frame: ReadFrame, file: string, input: Input) {
    const reads = frame.consumed.get(file);
    if (reads) reads.add(input);
    else frame.consumed.set(file, new Set([input]));
  }

  private async input(file: string): Promise<Input> {
    const frame = this.replayReads.getStore() ?? this.publication;
    const input = await this.probeFile(file);
    this.consume(frame, file, input);
    return input;
  }

  /** Cache discovery shares the request snapshot without claiming a compiler read. */
  probeFile(file: string): Promise<Input> {
    const current = this.replayReads.getStore() ?? this.publication;
    let pending: Promise<Input> | undefined;
    let directory = false;
    for (
      let frame: ReadFrame | undefined = current;
      frame;
      frame = frame.parent
    ) {
      directory ||= frame.directories.has(file);
      pending = frame.inputs.get(file);
      if (pending) break;
    }

    if (!pending) {
      recordCompilationDiagnostic("input-read", { file });
      pending = this.io.run(() =>
        readInput(file, directory ? readFile : this.reader)
      );
      current.inputs.set(file, pending);
      void pending.catch(() => {
        if (current.inputs.get(file) === pending) current.inputs.delete(file);
      });
    } else recordCompilationDiagnostic("input-reuse", { file });

    return pending;
  }

  /** Missing files are snapshot values too; never reread an observed absence. */
  async readOptionalFile(file: string): Promise<Uint8Array | undefined> {
    const input = await this.input(file);
    if (input.readError) throw input.readError;
    return input.bytes;
  }

  async readFile(file: string): Promise<Uint8Array> {
    const input = await this.input(file);
    if (input.readError) throw input.readError;
    if (input.bytes) return input.bytes;

    // Preserve the native error, including the original path and error code.
    return this.io.run(() => this.reader(file));
  }

  async fingerprint(
    files: Iterable<string>
  ): Promise<Map<string, string | null>> {
    return new Map(
      await Promise.all(
        [...new Set(files)].map(
          async (file) => [file, (await this.input(file)).digest] as const
        )
      )
    );
  }

  async unchanged(files: ReadonlyMap<string, string | null>): Promise<boolean> {
    for (const [file, digest] of files)
      if (digest?.startsWith("directory:"))
        (this.replayReads.getStore() ?? this.publication).directories.add(file);

    const reads = await Promise.all(
      [...files].map(async ([file, digest]) => ({
        file,
        digest,
        input: await this.probeFile(file)
      }))
    );
    if (reads.some(({ input, digest }) => input.digest !== digest))
      return false;

    const frame = this.replayReads.getStore() ?? this.publication;
    for (const { file, input } of reads) this.consume(frame, file, input);
    return true;
  }

  configurationFiles(files: Iterable<string>): string[] {
    const result = new Set<string>();

    for (const file of files) {
      const directory = dirname(file);
      (this.replayReads.getStore() ?? this.publication).directories.add(
        directory
      );

      let paths = this.configurations.get(directory);

      if (!paths) {
        paths = configurationFiles([file]);
        this.configurations.set(directory, paths);
      }

      for (const path of paths) result.add(path);
    }

    return [...result];
  }

  async hasExternalBabelConfiguration(
    files: ReadonlyMap<string, string | null>
  ): Promise<boolean> {
    for (const [file, value] of files) {
      if (value === null) continue;
      if (/(?:\.babelrc(?:\.|$)|\.babelignore$|babel\.config\.)/.test(file))
        return true;
      if (!file.endsWith("/package.json")) continue;

      const input = this.probeFile(file);
      let pending = this.packages.get(input);

      if (!pending) {
        pending = input.then(
          ({ bytes }) => {
            if (!bytes) return true;
            try {
              return Boolean(
                JSON.parse(Buffer.from(bytes).toString("utf8")).babel
              );
            } catch {
              return true;
            }
          },
          () => true
        );
        this.packages.set(input, pending);
      }

      if (await pending) return true;
    }

    return false;
  }

  /** Keep a readable file backing through publication while the caller owns
   * the returned contents. The caller may supply an overlay or a virtual file. */
  async observeCallerBacking(file: string): Promise<boolean> {
    try {
      this.observePhysicalDigest(file, await fileDigest(file, this.io));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      return false;
    }
  }

  /** Bytes already selected independently of the caller's source overlay. */
  observePhysicalDigest(file: string, digest: string | null): void {
    const { physical } = this.replayReads.getStore() ?? this.publication;
    const digests = physical.get(file);
    if (digests) digests.add(digest);
    else physical.set(file, new Set([digest]));
  }

  /** Kept until the outer build publishes, including warm compilation results. */
  observeResolutions(validate: () => Promise<string[]>): void {
    (this.replayReads.getStore() ?? this.publication).resolutions.add(validate);
  }

  /** Check the physical file after all asynchronous resolver validation. */
  observeFileRevision(
    file: string,
    matches: () => Promise<boolean>,
    reason?: string
  ): void {
    (this.replayReads.getStore() ?? this.publication).revisions.add({
      file,
      matches,
      reason
    });
  }

  describeChangedFile(file: string): string {
    for (const revision of this.publication.revisions)
      if (file === revision.file && revision.reason)
        return file + " (" + revision.reason + ")";
    return file;
  }

  /** Check real inputs again before accepting results, even with a custom reader. */
  async validate(): Promise<{ files: string[]; directories: string[] }> {
    const files: string[] = [];
    const directories: string[] = [];
    // Resolvers may wait for the host. Validate the bytes after that work settles.
    for (const validate of this.publication.resolutions)
      for (const file of await validate())
        if (!files.includes(file)) files.push(file);
    for (const { file, matches } of this.publication.revisions) {
      if (!(await matches()) && !files.includes(file)) files.push(file);
    }

    const paths = new Set([
      ...this.publication.consumed.keys(),
      ...this.publication.physical.keys()
    ]);
    await Promise.all(
      [...paths].map(async (file) => {
        const consumed = this.publication.consumed.get(file) ?? [];
        const physical = this.publication.physical.get(file);
        recordCompilationDiagnostic("input-validate", { file });
        const current = await fileDigest(file, this.io);
        if (physical && (physical.size !== 1 || !physical.has(current))) {
          if (!files.includes(file)) files.push(file);
          return;
        }
        const changed = [...consumed].filter(
          ({ digest }) => digest !== current
        );
        if (!changed.length) return;
        const changedDirectory =
          current?.startsWith("directory:") &&
          changed.every(({ digest }) => digest?.startsWith("directory:"));
        if (!files.includes(file))
          (changedDirectory ? directories : files).push(file);
      })
    );

    if (this.cancelled)
      throw new Error(
        "Mincho compilation inputs were invalidated during compilation."
      );

    return { files: files.sort(), directories: directories.sort() };
  }
}

export function cacheDigest(value: string | Uint8Array): string {
  if (compilationDiagnosticsEnabled())
    return measureCompilationPhaseSync("cache-hash", () =>
      createHash("sha256").update(value).digest("hex")
    );

  return createHash("sha256").update(value).digest("hex");
}

async function readInput(file: string, reader: Reader): Promise<Input> {
  try {
    const bytes = await reader(file);
    recordCompilationDiagnostic("input-hash", {
      file,
      bytes: bytes.byteLength
    });

    return { bytes, digest: cacheDigest(bytes) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EISDIR") {
      let entries: string[];
      try {
        entries = await readdir(file);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "ENOTDIR" || code === "ENOENT")
          throw new Error(`Mincho inputs changed during compilation: ${file}`, {
            cause
          });
        throw cause;
      }
      return {
        readError: error,
        digest: "directory:" + cacheDigest(JSON.stringify(entries.sort()))
      };
    }
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ENOTDIR"
    )
      return { digest: null };

    throw error;
  }
}

export async function fileDigest(
  file: string,
  io = getCompilationIoPool()
): Promise<string | null> {
  return (await io.run(() => readInput(file, readFile))).digest;
}

export function configurationFiles(files: Iterable<string>): string[] {
  const inputs = [...files];
  const sourceDirectories = new Set(inputs.map((file) => dirname(file)));
  const directories = new Set<string>();

  for (const file of inputs)
    for (
      let directory = dirname(file);
      !directories.has(directory);
      directory = dirname(directory)
    ) {
      directories.add(directory);

      if (directory === dirname(directory)) break;
    }

  return [...directories].flatMap((directory) => [
    ...(sourceDirectories.has(directory) ? [directory] : []),
    ...[
      "package.json",
      "tsconfig.json",
      ".pnp.cjs",
      ".pnp.data.json",
      "yarn.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      ".babelrc",
      ".babelrc.json",
      ".babelrc.js",
      ".babelrc.cjs",
      ".babelrc.mjs",
      ".babelrc.cts",
      ".babelignore",
      "babel.config.js",
      "babel.config.cjs",
      "babel.config.json",
      "babel.config.mjs",
      "babel.config.cts",
      "babel.config.ts",
      "babel.config.mts"
    ].map((name) => join(directory, name))
  ]);
}

export async function fingerprintFiles(
  files: Iterable<string>,
  io = getCompilationIoPool()
): Promise<Map<string, string | null>> {
  return new Map(
    await Promise.all(
      [...new Set(files)].map(
        async (file) => [file, await fileDigest(file, io)] as const
      )
    )
  );
}

export async function unchangedFiles(
  fingerprints: ReadonlyMap<string, string | null>,
  io = getCompilationIoPool()
): Promise<boolean> {
  const current = await fingerprintFiles(fingerprints.keys(), io);

  return [...fingerprints].every(
    ([file, digest]) => current.get(file) === digest
  );
}

export async function hasExternalBabelConfiguration(
  files: ReadonlyMap<string, string | null>,
  io = getCompilationIoPool()
): Promise<boolean> {
  return new CompilationInputs(undefined, io).hasExternalBabelConfiguration(
    files
  );
}
