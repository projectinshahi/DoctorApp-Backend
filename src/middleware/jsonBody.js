const express = require('express');

// The default express.json() limit is 100kb. A QBank bulk create carries up
// to 100 questions (MAX_BULK_QUESTIONS), and long MCQs with long explanations
// pass 100kb easily, so the parser refused them with 413 "request entity too
// large". 5mb leaves plenty of room; the admin app also keeps each bulk
// request under ~1 MB. File uploads go through multer (multipart), which this
// parser does not touch.
const JSON_BODY_LIMIT = '5mb';

const jsonBody = express.json({ limit: JSON_BODY_LIMIT });

module.exports = { jsonBody, JSON_BODY_LIMIT };
