import cors from 'cors'
import { NextFunction, Request, RequestHandler, Response } from 'express'

const SHAPESHIFT_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*shapeshift\.com$/i
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|([a-z0-9-]+\.)+localhost)(:\d+)?$/i

export const isAppOrigin = (origin: string): boolean => SHAPESHIFT_ORIGIN.test(origin) || LOCAL_ORIGIN.test(origin)

export const appOriginCors = (methods: string[]): RequestHandler => {
  const appCors = cors({ origin: true, methods, maxAge: 600 })
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin
    if (origin !== undefined && !isAppOrigin(origin)) {
      res.status(403).json({ error: 'Origin not allowed' })
      return
    }
    appCors(req, res, next)
  }
}
