import { ResultCode } from '@that-sky/qwd-protocol'

export const ErrorCode = Object.freeze({
  OK: ResultCode.OK,
  BAD_REQUEST: ResultCode.BAD_REQUEST,
  NOT_FOUND: ResultCode.NOT_FOUND,
  CONFLICT: ResultCode.CONFLICT,
  NO_CAPACITY: ResultCode.NO_CAPACITY,
  STALE_PLAN: ResultCode.STALE_PLAN,
  INTERNAL: ResultCode.INTERNAL
})

export const fail = (code: any, message: any, extra?: any) => ({
  code,
  data: extra === undefined ? { message } : { message, ...extra }
});

export const ok = (data: any) => (data === undefined ? { code: ErrorCode.OK, data: { accepted: true } } : { code: ErrorCode.OK, data });
