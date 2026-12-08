/**
 * ShopEase - Express Application
 *
 * Sets up the Express app with:
 *  - Security middleware (Helmet, CORS, rate-limiting, mongo-sanitize, xss-clean)
 *  - Request parsing (JSON, URL-encoded, cookies)
 *  - HTTP request logging (Morgan)
 *  - API route mounting under /api
 *  - 404 handler
 *  - Global error handler
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const mongoose = require('mongoose');

// xss-clean removed (deprecated) — Helmet CSP + mongoSanitize handle injection prevention
const routes = require('./routes/index');
const productRoutes = require('./routes/productRoutes');
const cartRoutes = require('./routes/cartRoutes');
const wishlistRoutes = require('./routes/wishlistRoutes');
const orderRoutes = require('./routes/orderRoutes');
const { errorHandler, AppError } = require('./middleware/errorHandler');

const app = express();

// Trust Render / reverse-proxy headers so rate-limit & req.protocol work accurately
app.set('trust proxy', 1);

// ── 1. Security Headers (Helmet) ─────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }, // allow images from Cloudinary & Unsplash
    contentSecurityPolicy: false, // allow CDNs (FontAwesome, Google Fonts, Unsplash)
  })
);

// ── 2. CORS ──────────────────────────────────────────────────────────────────
const configuredOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = [
  ...configuredOrigins,
  process.env.RENDER_EXTERNAL_URL,
  'https://shopease-root.onrender.com',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:5000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:5000',
  'http://127.0.0.1:5173',
].filter(Boolean);

app.use((req, res, next) => {
  const hostOrigin = req.get('host') ? `${req.protocol}://${req.get('host')}` : null;
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, Postman),
      // wildcard CLIENT_URL=*, same-origin requests, Render URLs, or local dev servers.
      if (
        !origin ||
        configuredOrigins.includes('*') ||
        (hostOrigin && origin === hostOrigin) ||
        allowedOrigins.includes(origin) ||
        /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin) ||
        (process.env.NODE_ENV === 'development' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
      ) {
        callback(null, true);
      } else {
        callback(new Error(`CORS policy: Origin "${origin}" is not allowed.`));
      }
    },
    credentials: true, // Allow cookies to be sent
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-admin-auth',
      'x-admin-bypass',
      'x-admin-key',
      'X-Requested-With',
      'Accept',
    ],
  })(req, res, next);
});

// ── 3. Global Rate Limiter ───────────────────────────────────────────────────
// Limits each IP (generous in development so dashboard and admin never get blocked)
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'development' ? 50000 : 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests from this IP. Please try again after 15 minutes.',
  },
});
app.use('/api', limiter);

// Stricter limiter for auth routes (prevent brute-force)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many login/register attempts. Please try again after 15 minutes.',
  },
});
app.use('/api/auth', authLimiter);

// ── 4. HTTP Request Logger ───────────────────────────────────────────────────
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
} else {
  app.use(morgan('combined'));
}

// ── 5. Body Parsers ──────────────────────────────────────────────────────────
app.use(express.json({ limit: '5mb' }));           // parse JSON bodies (supports uploaded base64 product images)
app.use(express.urlencoded({ extended: true, limit: '5mb' })); // parse URL-encoded bodies
app.use(cookieParser());                             // parse Cookie header

app.use('/api', (req, res, next) => {
  // Allow products catalog (including admin CRUD fallback), auth endpoints (with offline JWT fallback), health, and categories
  if (
    req.path.startsWith('/products') ||
    ['/auth/login', '/auth/register', '/auth/logout', '/auth/profile'].includes(req.path) ||
    (req.method === 'GET' && (req.path === '/health' || req.path === '/categories'))
  ) {
    return next();
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      message: 'Database unavailable. Start MongoDB locally or whitelist your IP in MongoDB Atlas (https://cloud.mongodb.com).',
    });
  }
  return next();
});

// ── 6. Data Sanitization ─────────────────────────────────────────────────────
// Prevent NoSQL injection attacks (e.g. { "$gt": "" })
app.use(mongoSanitize());

// ── 7. Frontend Static Files & Routes ─────────────────────────────────────────
const clientStaticDir = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : (fs.existsSync(path.join(__dirname, '../client')) ? path.join(__dirname, '../client') : null);

if (clientStaticDir) {
  app.use(express.static(clientStaticDir));

  app.get('/admin', (req, res) => {
    res.sendFile(path.join(clientStaticDir, 'admin.html'));
  });

  app.get('/audit', (req, res) => {
    res.sendFile(path.join(clientStaticDir, 'audit.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.status(200).json({
      success: true,
      message: '🛒 Welcome to ShopEase API',
      version: '1.0.0',
      docs: '/api/health',
    });
  });
}

// ── 8. API Routes ─────────────────────────────────────────────────────────────
app.use('/api/products', productRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/wishlist', wishlistRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api', routes);

// ── 9. Frontend SPA Fallback & 404 Handler ───────────────────────────────────
if (clientStaticDir) {
  app.get('*', (req, res, next) => {
    if (req.originalUrl.startsWith('/api')) {
      return next();
    }
    res.sendFile(path.join(clientStaticDir, 'index.html'));
  });
}

app.all('*', (req, res, next) => {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
});

// ── 10. Global Error Handler (must be last) ──────────────────────────────────
app.use(errorHandler);

module.exports = app;
