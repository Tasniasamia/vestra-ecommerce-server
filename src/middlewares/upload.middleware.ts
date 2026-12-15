import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { AppError } from "../utils/AppError";

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const uploader = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 10,
  },
});

function wrapMulter(middleware: ReturnType<typeof uploader.single> | ReturnType<typeof uploader.array>) {
  return (req: Request, res: Response, next: NextFunction) => {
    middleware(req, res, (err: unknown) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return next(new AppError("File is too large. Maximum allowed size is 10 MB.", 400));
        }
        if (err.code === "LIMIT_FILE_COUNT") {
          return next(new AppError("Too many files. Maximum 10 files allowed per upload.", 400));
        }
        return next(new AppError(err.message, 400));
      }
      return next(err);
    });
  };
}

export const uploadSingleFile = wrapMulter(uploader.single("file"));
export const uploadMultipleFiles = wrapMulter(uploader.array("files", 10));
