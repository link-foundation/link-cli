const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

// Windows can briefly deny a file operation while another process has a
// handle open. Retry under the caller's lock without changing the operation.
export function retryWindowsFileOperation(operation, onError, platform = process.platform) {
  let delay = 5;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      onError?.(error);
      if (
        platform !== 'win32' ||
        delay > 40 ||
        !['EACCES', 'EBUSY', 'EPERM'].includes(error.code)
      ) {
        throw error;
      }
      Atomics.wait(waitBuffer, 0, 0, delay);
      delay *= 2;
    }
  }
}
