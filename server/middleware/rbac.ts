import type { Response, NextFunction } from 'express'
import type { AuthenticatedRequest } from './auth.js'

export function requireRole(...roles: string[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user && !req.authorizationContext) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication required',
      })
    }
    const context = req.authorizationContext
    const allowed = context
      ? (context.globalRole === 'admin' && roles.includes('admin'))
        || context.authorizations.some(authorization => authorization.role !== 'admin' && roles.includes(authorization.role))
      : roles.includes(req.user!.role)
    if (!allowed) {
      return res.status(403).json({
        error: 'Forbidden',
        message: `This action requires one of the following roles: ${roles.join(', ')}`,
      })
    }
    next()
  }
}
