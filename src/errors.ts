export class ProtocolError extends Error {
  details: unknown
  /** Bits consumed before the failure, when the error came from a codec. */
  consumedBits?: number

  constructor(message: string, details: unknown = undefined) {
    super(message);
    this.name = 'ProtocolError';
    this.details = details;
  }
}

export class AdmissionError extends Error {
  code: string

  constructor(message = 'room capacity reserved') {
    super(message);
    this.name = 'AdmissionError';
    this.code = 'NO_CAPACITY';
  }
}

export class StateError extends Error {
  details: unknown

  constructor(message: string, details: unknown = undefined) {
    super(message);
    this.name = 'StateError';
    this.details = details;
  }
}
