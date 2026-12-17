import type { SFTPWrapper, Stats, FileEntry } from "ssh2";
import ssh2 from "ssh2";
import { createHash, randomUUID } from "node:crypto";

const chunkBytes = 16 * 1024;
export type RemoteFile = {
  path: string;
  text: string;
  base64: string;
  bytes: number;
  modifiedAt?: string;
  readAt: string;
};

export type SftpProgress = {
  phase: (name: string) => void;
  active: () => boolean;
};

function requests(progress: SftpProgress) {
  return <T = void>(
    phase: string,
    send: (done: (err: Error | undefined | null, value: T) => void) => void,
  ) => {
    if (!progress.active()) throw new Error("SFTP upload cancelled.");
    progress.phase(phase);
    return new Promise<T>((resolve, reject) =>
      send((err, value) => (err ? reject(err) : resolve(value))),
    );
  };
}

export async function stageProgram(
  sftp: SFTPWrapper,
  progress: SftpProgress,
  name: string,
  data: Buffer,
) {
  if (
    !/^[a-z0-9_][a-z0-9_ .()-]{0,119}\.(cpz|lpz)$/i.test(name) ||
    !data.length ||
    data.length > 64 * 1024 * 1024
  )
    throw new Error("Invalid program filename or size.");
  const request = requests(progress);
  const dir = "/program01";
  const path = `${dir}/${name}`;
  const temp = `${dir}/${randomUUID()}.tmp`;
  const rename = (from: string, to: string) =>
    request("Program rename", (done) =>
      sftp.rename(from, to, (error) => done(error, undefined)),
    );
  const current = async () => {
    const files = (
      await request<FileEntry[]>("Read program directory", (done) =>
        sftp.readdir(dir, done),
      )
    ).filter((file) => /\.(lpz|cpz)$/i.test(file.filename));
    const file = files[0];
    if (
      files.length > 1 ||
      (file &&
        ((file.attrs.mode & 0o170000) !== 0o100000 ||
          /[\/\\\x00-\x1f]/.test(file.filename)))
    )
      throw new Error(
        "Inspect /program01: expected at most one regular CPZ or LPZ file.",
      );
    return (
      file && {
        path: `${dir}/${file.filename}`,
        size: file.attrs.size,
        mtime: file.attrs.mtime,
      }
    );
  };
  const old = await current();
  const backup = old ? `${old.path}.${randomUUID()}.bak` : undefined;
  let moved = false,
    published = false;
  const mode = ssh2.utils.sftp.OPEN_MODE;
  const handle = await request<Buffer>("Create staged program", (done) =>
    sftp.open(temp, mode.READ | mode.WRITE | mode.CREAT | mode.EXCL, done),
  );
  try {
    try {
      for (let offset = 0; offset < data.length; offset += chunkBytes) {
        const size = Math.min(chunkBytes, data.length - offset);
        await request("Write program", (done) =>
          sftp.write(handle, data, offset, size, offset, (error) =>
            done(error, undefined),
          ),
        );
      }
      const stats = await metadata(sftp, handle, temp, data.length);
      if (stats?.size !== data.length)
        throw new Error("Cannot verify staged program size.");
      const buffer = Buffer.alloc(chunkBytes);
      for (let offset = 0; offset < data.length;) {
        const count = await request<number>("Verify program", (done) =>
          sftp.read(
            handle,
            buffer,
            0,
            Math.min(chunkBytes, data.length - offset),
            offset,
            done,
          ),
        );
        if (
          !count ||
          !buffer
            .subarray(0, count)
            .equals(data.subarray(offset, offset + count))
        )
          throw new Error("Staged program verification failed.");
        offset += count;
      }
    } finally {
      await request("Close program", (done) =>
        sftp.close(handle, (error) => done(error, undefined)),
      );
    }
    if (JSON.stringify(old) !== JSON.stringify(await current()))
      throw new Error("Program directory changed during upload.");
    if (old && backup) {
      await rename(old.path, backup);
      moved = true;
    }
    await rename(temp, path);
    published = true;
    const final = await current();
    if (final?.path !== path || final.size !== data.length)
      throw new Error("Cannot verify published program.");
    return { backup };
  } catch (error) {
    if (moved && !published && old && backup && progress.active())
      await rename(backup, old.path).then(
        () => {
          moved = false;
        },
        () => {},
      );
    throw new Error(
      `${error instanceof Error ? error.message : "Program upload failed."} Check /program01 before retrying.${moved ? ` Original: ${backup}` : ""}`,
    );
  } finally {
    if (!published && progress.active())
      await request("Remove staged program", (done) =>
        sftp.unlink(temp, (error) => done(error, undefined)),
      ).catch(() => {});
  }
}

/** Stage and verify before publishing. Standard SFTP v3 rename refuses
 * existing destinations. Never fall back to truncating a live file. */
export async function publishFile(
  sftp: SFTPWrapper,
  progress: SftpProgress,
  path: string,
  text: string,
  expected: string | null,
): Promise<{ file: RemoteFile; backup?: string }> {
  const data = Buffer.from(text);
  if (
    !data.length ||
    data.length > chunkBytes ||
    !/^\/[\w.-]+\/[\w.-]+$/.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid SFTP upload path or size.");
  const temp = `${path}.${randomUUID()}.tmp`;
  const backup = `${path}.${randomUUID()}.bak`;
  const request = requests(progress);
  const rename = (from: string, to: string) =>
    request("SFTP rename", (done) =>
      sftp.rename(from, to, (err) => done(err, undefined)),
    );
  const read = (name: string) => readFile(sftp, progress, name, 256 * 1024);
  const staged = await request<Buffer>("SFTP create temporary file", (done) =>
    sftp.open(temp, "wx", done),
  );
  let published = false;
  let moved = false;
  try {
    try {
      await request("SFTP upload", (done) =>
        sftp.write(staged, data, 0, data.length, 0, (err) =>
          done(err, undefined),
        ),
      );
    } finally {
      await request("SFTP close temporary file", (done) =>
        sftp.close(staged, (err) => done(err, undefined)),
      );
    }
    const base64 = data.toString("base64");
    if ((await read(temp)).base64 !== base64)
      throw new Error(
        "Staged file verification failed. Original left in place.",
      );
    if (expected !== null) {
      const current = await read(path);
      if (
        createHash("sha256")
          .update(Buffer.from(current.base64, "base64"))
          .digest("hex") !== expected
      )
        throw new Error(
          "Processor file changed. Refresh and review it before uploading.",
        );
      await rename(path, backup);
      moved = true;
    } else {
      try {
        await read(path);
        throw new Error("A file already exists. Refresh before uploading.");
      } catch (error) {
        if (statusCode(error) !== 2) throw error;
      }
    }
    await rename(temp, path);
    published = true;
    const file = await read(path);
    if (file.base64 !== base64)
      throw new Error("Uploaded file verification failed.");
    return { file, backup: moved ? backup : undefined };
  } catch (error) {
    if (moved && !published && progress.active()) {
      try {
        await rename(backup, path);
        moved = false;
      } catch {
        // An uncertain publish must never be overwritten.
      }
    }
    const reason =
      error instanceof Error ? error.message : "SFTP upload failed.";
    throw new Error(
      `${reason} Check ${path} before retrying.${moved ? ` Original: ${backup}` : ""}`,
    );
  } finally {
    if (!published && progress.active())
      await request("SFTP remove temporary file", (done) =>
        sftp.unlink(temp, (err) => done(err, undefined)),
      ).catch(() => {});
  }
}

function statusCode(error: unknown): number | undefined {
  return error !== null && typeof error === "object" && "code" in error ?
      Number(error.code)
    : undefined;
}

async function metadata(
  sftp: SFTPWrapper,
  handle: Buffer,
  path: string,
  maximumBytes: number,
): Promise<Stats | undefined> {
  const stat = await new Promise<Stats | undefined>((resolve, reject) =>
    sftp.fstat(handle, (error, value) => {
      // Some embedded SFTP servers omit FSTAT or answer with generic FAILURE.
      // OPEN/READ still enforce access; do not replace SFTP with console commands.
      if (error && [4, 8].includes(statusCode(error) ?? -1)) resolve(undefined);
      else if (error) reject(error);
      else resolve(value);
    }),
  );
  if (!stat) return;
  if (
    stat.size !== undefined &&
    (!Number.isSafeInteger(stat.size) || stat.size < 0)
  )
    throw new Error("SFTP returned an invalid file size.");
  if (stat.size > maximumBytes)
    throw new Error(
      `${path} exceeds the ${maximumBytes / 1024} KiB download limit.`,
    );
  const type = stat.mode & 0o170000;
  if (type && type !== 0o100000)
    throw new Error(`${path} is not a regular file.`);
  return stat;
}

export async function readFile(
  sftp: SFTPWrapper,
  progress: SftpProgress,
  path: string,
  maximumBytes: number,
): Promise<RemoteFile> {
  if (
    !path.startsWith("/") ||
    /[\x00-\x1f]/.test(path) ||
    path.split("/").includes("..")
  )
    throw new Error("Use an absolute SFTP file path without traversal.");
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    maximumBytes > 2 * 1024 * 1024
  )
    throw new Error("SFTP read limit must be 1 byte to 2 MiB.");
  progress.phase(`SFTP open ${path}`);
  const handle = await new Promise<Buffer>((resolve, reject) =>
    sftp.open(path, "r", (error, value) =>
      error ? reject(error) : resolve(value),
    ),
  );
  let failed = false;
  try {
    if (!progress.active()) throw new Error("SFTP download cancelled.");
    progress.phase("SFTP file metadata");
    const before = await metadata(sftp, handle, path, maximumBytes);
    const chunks: Buffer[] = [];
    let length = 0;
    while (true) {
      if (!progress.active()) throw new Error("SFTP download cancelled.");
      progress.phase(`SFTP read ${path.slice(path.lastIndexOf("/") + 1)}`);
      // Read one extra byte at the limit to distinguish exact-size EOF from an
      // oversized file. Short DATA packets are not EOF and must not truncate it.
      const buffer = Buffer.alloc(
        Math.min(chunkBytes, maximumBytes - length + 1),
      );
      const count = await new Promise<number>((resolve, reject) =>
        sftp.read(handle, buffer, 0, buffer.length, length, (error, count) =>
          error ? reject(error) : resolve(count),
        ),
      );
      if (!Number.isInteger(count) || count < 0 || count > buffer.length)
        throw new Error("SFTP returned an invalid read length.");
      if (!count) break;
      length += count;
      if (length > maximumBytes)
        throw new Error(
          `${path} exceeded the ${maximumBytes / 1024} KiB download limit.`,
        );
      chunks.push(buffer.subarray(0, count));
    }
    if (!progress.active()) throw new Error("SFTP download cancelled.");
    progress.phase(`SFTP verify ${path}`);
    const after = await metadata(sftp, handle, path, maximumBytes);
    if (
      (before?.size !== undefined && before.size !== length) ||
      (after?.size !== undefined && after.size !== length) ||
      (before?.mtime !== undefined &&
        after?.mtime !== undefined &&
        before.mtime !== after.mtime)
    )
      throw new Error(
        `${path} changed or was truncated during download. Download it again.`,
      );
    const data = Buffer.concat(chunks, length);
    const mtime = after?.mtime ?? before?.mtime;
    return {
      path,
      text: data.toString("utf8"),
      base64: data.toString("base64"),
      bytes: data.length,
      modifiedAt:
        mtime && Number.isInteger(mtime) && mtime > 0 && mtime <= 0xffffffff ?
          new Date(mtime * 1000).toISOString()
        : undefined,
      readAt: new Date().toISOString(),
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (progress.active()) {
      progress.phase(`SFTP close ${path}`);
      await new Promise<void>((resolve, reject) =>
        sftp.close(handle, (error) => (error ? reject(error) : resolve())),
      ).catch((error) => {
        if (!failed) throw error;
      });
    }
  }
}
