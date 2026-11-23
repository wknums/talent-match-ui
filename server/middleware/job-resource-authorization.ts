import type { Router } from 'express'
import type { AuthenticatedRequest } from './auth.js'
import { jobRepo, applicationRepo } from '../storage/repos/index.js'
import { sendAuthorizationError, mapAuthorizationError } from '../services/authorization-errors.js'

/** Resource integrity precedes global privilege. Simple-mode policy is unchanged. */
export function authorizeJobResources(router: Router, applications = false) {
  for (const parameter of applications ? ['jobId', 'applicationId'] : ['jobId']) {
    router.param(parameter, async (req: AuthenticatedRequest, res, next, value) => {
      const context = req.authorizationContext
      if (!context) { next(); return }
      try {
        const application = parameter === 'applicationId' ? await applicationRepo.getById(value) : undefined
        if (parameter === 'applicationId' && !application) {
          res.status(404).json({ error: 'not_found', message: 'Application not found.' }); return
        }
        const job = await jobRepo.getById(application?.jobId ?? value)
        if (!job) { res.status(404).json({ error: 'not_found', message: 'Job not found.' }); return }
        if (!job.organizationId || !job.departmentId || !await jobRepo.isValidScope(job.organizationId, job.departmentId)) {
          sendAuthorizationError(req, res, mapAuthorizationError(undefined, { code: 'invalid_job_scope', statusCode: 403 }))
          return
        }
        const readOnly = req.method === 'GET' || req.method === 'HEAD'
        if (context.globalRole !== 'admin' && !context.authorizations.some(row =>
          row.role !== 'admin' && (readOnly || row.role !== 'business_panel')
          && row.organizationId === job.organizationId
          && (row.departmentId === null || row.departmentId === job.departmentId))) {
          sendAuthorizationError(req, res, mapAuthorizationError(undefined, { code: 'forbidden', statusCode: 403 }))
          return
        }
        next()
      } catch (error) { next(error) }
    })
  }
}
