import { ResultCode } from '@that-sky/qwd-protocol'

/**
 * Every control-plane result code is the shared protocol table itself.
 *
 * There is no separate node-side enum: a code added to the protocol is
 * immediately valid here, and the manager and the node can never disagree
 * about a numeric value.
 */
export const ErrorCode = ResultCode

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode]

export const fail = (code: any, message: any, extra?: any) => ({
  code,
  data: extra === undefined ? { message } : { message, ...extra }
});

export const ok = (data: any) => (data === undefined ? { code: ErrorCode.OK, data: { accepted: true } } : { code: ErrorCode.OK, data });

