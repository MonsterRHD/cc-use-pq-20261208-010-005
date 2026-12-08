export class ScheduleError extends Error {
  constructor(status,message,details) {
    super(message);
    this.name = 'ScheduleError';
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}
