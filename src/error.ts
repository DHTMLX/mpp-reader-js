export type ReadErrorCode =
  | "not_a_container"
  | "unsupported_format"
  | "password_protected"
  | "malformed";

/**
 * Thrown by `read` when no useful structure can be produced. Everything less
 * severe is a diagnostic in the returned value, never an exception.
 */
export class ReadError extends Error {
  readonly code: ReadErrorCode;
  /** `unsupported_format`: the format identity the file declares, if any. */
  readonly identity?: string;
  /** `malformed`: the container stream the damage was found in. */
  readonly stream?: string;
  /** `malformed`: the byte offset within that stream. */
  readonly offset?: number;

  constructor(
    code: ReadErrorCode,
    message: string,
    details: { identity?: string; stream?: string; offset?: number } = {},
  ) {
    super(message);
    this.name = "ReadError";
    this.code = code;
    if (details.identity !== undefined) this.identity = details.identity;
    if (details.stream !== undefined) this.stream = details.stream;
    if (details.offset !== undefined) this.offset = details.offset;
  }
}

export function notAContainer(): ReadError {
  return new ReadError(
    "not_a_container",
    "input is neither a Compound File Binary container nor an XML document",
  );
}

export function unsupportedFormat(identity?: string): ReadError {
  return new ReadError(
    "unsupported_format",
    `unsupported project format${identity === undefined ? "" : `: ${identity}`}`,
    { identity },
  );
}

export function passwordProtected(): ReadError {
  return new ReadError("password_protected", "the project is password protected");
}

export function malformed(message: string, stream?: string, offset?: number): ReadError {
  return new ReadError("malformed", `malformed project file: ${message}`, { stream, offset });
}

/**
 * A recoverable decoding failure, returned rather than thrown so that only
 * `ReadError` ever crosses the public boundary as an exception.
 */
export class Failure {
  constructor(readonly message: string) {}
}

export type Result<T> = T | Failure;
