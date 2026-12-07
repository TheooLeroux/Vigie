export class ApiError extends Error {
  retryAfter?: number;
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
