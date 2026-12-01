import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import {
  VIDEOS_SUBDIR,
  DOCUMENTS_SUBDIR,
} from "../services/googleDriveService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEMP_UPLOAD_DIR = path.join(__dirname, "../uploads/temp");
[TEMP_UPLOAD_DIR, VIDEOS_SUBDIR, DOCUMENTS_SUBDIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (file.fieldname === "videoFile") {
      cb(null, VIDEOS_SUBDIR);
    } else if (file.fieldname === "documentFile") {
      cb(null, DOCUMENTS_SUBDIR);
    } else {
      cb(null, TEMP_UPLOAD_DIR);
    }
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const sanitizedName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_-]/g, "_");
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    cb(null, `${file.fieldname}-${sanitizedName}-${uniqueSuffix}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  if (file.fieldname === "videoFile") {
    // Allow .mp4 video or .mp3 audio
    const lowerName = file.originalname.toLowerCase();
    const isMp4OrMp3 =
      file.mimetype === "video/mp4" ||
      file.mimetype === "audio/mpeg" ||
      file.mimetype === "audio/mp3" ||
      lowerName.endsWith(".mp4") ||
      lowerName.endsWith(".mp3");
    if (isMp4OrMp3) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Pitch media must be an .mp4 video or .mp3 audio file (Maximum 25 MB for direct upload, or provide a Google Drive link)."
        )
      );
    }
  } else if (file.fieldname === "documentFile") {
    // Strictly .pdf as specified by user
    const isPdf =
      file.mimetype === "application/pdf" ||
      file.originalname.toLowerCase().endsWith(".pdf");
    if (isPdf) {
      cb(null, true);
    } else {
      cb(new Error("Supplementary proposal must strictly be a .pdf file (Maximum 5 MB)."));
    }
  } else {
    cb(null, true);
  }
};

const multerUploader = multer({
  storage,
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB ceiling for direct file uploads
  },
  fileFilter,
}).fields([
  { name: "videoFile", maxCount: 1 },
  { name: "documentFile", maxCount: 1 },
]);

/**
 * Middleware wrapper enforcing:
 * 1. Teams can upload BOTH a Pitch Video (Google Drive link or .mp4 <= 25 MB)
 *    AND a Proposal Deck (Google Drive link or .pdf <= 5 MB) without one replacing the other.
 *    Submitting both is encouraged; at least one is required.
 * 2. YouTube links are strictly disallowed.
 */
export const submissionUpload = (req, res, next) => {
  multerUploader(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          message:
            "File size limit exceeded. Uploaded pitch video must be <= 25 MB and PDF proposal must be <= 5 MB. Alternatively, provide a Google Drive link.",
        });
      }
      return res.status(400).json({ message: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ message: err.message });
    }

    const videoDriveUrl = (req.body?.videoDriveUrl || req.body?.videoUrl || "").trim();
    const documentDriveUrl = (req.body?.documentDriveUrl || req.body?.documentUrl || "").trim();
    const hasVideoFile = Boolean(req.files && req.files.videoFile && req.files.videoFile[0]);
    const hasDocumentFile = Boolean(req.files && req.files.documentFile && req.files.documentFile[0]);
    const hasVideo = Boolean(videoDriveUrl || hasVideoFile);
    const hasDocument = Boolean(documentDriveUrl || hasDocumentFile);

    // Strictly disallow YouTube links
    if (
      (videoDriveUrl && (/youtube\.com/i.test(videoDriveUrl) || /youtu\.be/i.test(videoDriveUrl))) ||
      (documentDriveUrl && (/youtube\.com/i.test(documentDriveUrl) || /youtu\.be/i.test(documentDriveUrl)))
    ) {
      return res.status(400).json({
        message:
          "YouTube links are strictly not allowed. Please upload your file to Google Drive and provide a Google Drive view link.",
      });
    }

    // At least one submission format (video and/or PDF) is required
    if (!hasVideo && !hasDocument) {
      return res.status(400).json({
        message:
          "Please provide at least one submission: your pitch video (Google Drive link or .mp4 <= 25 MB) and/or your proposal document (Google Drive link or .pdf <= 5 MB). Submitting both is encouraged.",
      });
    }

    // If a video link is provided, verify it is a valid Google Drive URL
    if (videoDriveUrl && !videoDriveUrl.includes("drive.google.com")) {
      return res.status(400).json({
        message:
          "Pitch video link must be a valid Google Drive link (e.g. https://drive.google.com/file/d/.../view).",
      });
    }

    // If a document link is provided, verify it is a valid Google Drive URL
    if (documentDriveUrl && !documentDriveUrl.includes("drive.google.com")) {
      return res.status(400).json({
        message:
          "Proposal document link must be a valid Google Drive link (e.g. https://drive.google.com/file/d/.../view).",
      });
    }

    // Enforce 25 MB limit on uploaded .mp4 (if provided)
    if (hasVideoFile) {
      const video = req.files.videoFile[0];
      if (video.size > 25 * 1024 * 1024) {
        try {
          fs.unlinkSync(video.path);
        } catch {}
        return res.status(400).json({
          message: `Pitch video exceeds the 25 MB limit (Current: ${(
            video.size /
            (1024 * 1024)
          ).toFixed(1)} MB). Please switch to the "Google Drive Link" option or compress your video.`,
        });
      }
    }

    // Enforce 5 MB limit on .pdf (if provided)
    if (hasDocumentFile) {
      const doc = req.files.documentFile[0];
      if (doc.size > 5 * 1024 * 1024) {
        try {
          fs.unlinkSync(doc.path);
        } catch {}
        return res.status(400).json({
          message: `Proposal PDF exceeds the 5 MB limit (Current: ${(
            doc.size /
            (1024 * 1024)
          ).toFixed(1)} MB). Maximum allowed size is 5 MB.`,
        });
      }
    }

    next();
  });
};
