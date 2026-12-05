
process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});

process.on('exit', (code) => {
  console.log('Process exiting with code:', code);
});

const express = require('express');
const cors = require('cors');
const config = require('./config/env');
const healthRoutes = require('./routes/health.routes');
const errorHandler = require('./middleware/errorHandler');
const { jsonBody } = require('./middleware/jsonBody');
const authRoutes = require('./routes/auth.routes');
const courseRoutes = require('./routes/course.routes');
const subjectRoutes = require('./routes/subject.routes');
const selectionRoutes = require('./routes/selection.routes');
const chapterRoutes = require('./routes/chapter.route');
const { getAllChapters } = require('./controllers/chapter.controller');
const authenticateAdmin = require('./middleware/authenticateAdmin');
const lessonRoutes = require('./routes/lesson.route');
const profileRoutes = require('./routes/profile.routes');
const uploadRoutes = require('./routes/upload.routes');
const adminRoutes = require('./routes/admin.routes');
const testRoutes = require('./routes/test.routes');
const rapidRecallRoutes = require('./routes/rapidRecall.routes');
const planRoutes = require('./routes/plan.routes');
const subscriptionRoutes = require('./routes/subscription.routes');
const questionBankRoutes = require('./routes/questionBank.route');
const quizRoutes = require('./routes/quiz.routes');
const path = require('path');



const app = express();
// Render puts one proxy in front of the app: trust it so req.ip is the
// client's address (the auth rate limits key on it).
app.set('trust proxy', 1);


app.use(cors());
app.use(jsonBody); // 5mb, see middleware/jsonBody.js

app.use('/api', healthRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/users/me/selection', selectionRoutes);

// Flat admin listing — every chapter, whichever parent it hangs off.
// Declared before the nested mount so it is not shadowed by it.
app.get('/api/chapters', authenticateAdmin, getAllChapters);
app.use('/api/course-types/:courseTypeId/chapters', chapterRoutes);
app.use('/api/chapters/:chapterId/lessons', lessonRoutes);
app.use('/api', lessonRoutes);
app.use('/api/users/me', profileRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/admin', adminRoutes);
app.use('/api/admin', testRoutes);
app.use('/api/admin', rapidRecallRoutes);
app.use('/api/admin', require('./routes/push.routes'));
app.use('/api/admin', require('./routes/webUser.routes'));
app.use('/api/admin', require('./routes/adminSubscription.routes'));
app.use('/api', planRoutes);
app.use('/api/users/me/subscription-status', subscriptionRoutes);
app.use('/api', questionBankRoutes);
app.use('/api', quizRoutes);
app.use('/api/uploads', require('./routes/upload.routes'));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));




app.use(errorHandler);

app.listen(config.port, () => {
  console.log(`Server running on port ${config.port}`);
});
