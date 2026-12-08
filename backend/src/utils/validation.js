const { z } = require('zod');

function formatZodError(err) {
  return err.issues.map((issue) => ({
    path: issue.path.join('.') || 'body',
    message: issue.message
  }));
}

function validateBody(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'ValidationError',
        details: formatZodError(parsed.error)
      });
    }
    req.validatedBody = parsed.data;
    return next();
  };
}

function validateQuery(schema) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'ValidationError',
        details: formatZodError(parsed.error)
      });
    }
    req.validatedQuery = parsed.data;
    return next();
  };
}

const symbolSchema = z
  .string()
  .trim()
  .min(3)
  .max(20)
  .regex(/^[A-Za-z0-9]+$/, 'Symbol must be alphanumeric')
  .transform((s) => s.toUpperCase());

module.exports = {
  formatZodError,
  validateBody,
  validateQuery,
  symbolSchema
};
