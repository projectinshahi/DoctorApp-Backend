const PAYLOAD_TOO_LARGE_MESSAGE =
  'This upload is too big to send at once. Try fewer questions per upload.';

function errorHandler(err, req, res, next) {
  // The JSON body parser refused a body over its limit (middleware/jsonBody.js).
  // Its own message, "request entity too large", means nothing to an admin.
  if (err && err.type === 'entity.too.large') {
    console.error(`Payload too large: ${req.method} ${req.originalUrl} ` +
      `(${err.length ?? '?'} bytes, limit ${err.limit ?? '?'})`);
    return res.status(413).json({
      error: {
        message: PAYLOAD_TOO_LARGE_MESSAGE,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
      },
    });
  }

  console.error(err.stack);
  res.status(err.status || 500).json({
    error: {
      message: err.message || 'Internal Server Error',
      status: err.status || 500,
    },
  });
}

module.exports = errorHandler;
module.exports.PAYLOAD_TOO_LARGE_MESSAGE = PAYLOAD_TOO_LARGE_MESSAGE;
