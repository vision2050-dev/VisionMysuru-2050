import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { google } from "googleapis";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Target Google Drive folder provided by the user for VisionMysuru 2050 Edition 2
export const TARGET_DRIVE_FOLDER_ID =
  process.env.GOOGLE_DRIVE_FOLDER_ID || "1UKXUmqcMewEhw_KG7L1Fe740yCd6fX2e";

export const APPS_SCRIPT_URL =
  process.env.GOOGLE_APPS_SCRIPT_URL ||
  "https://script.google.com/macros/s/AKfycby7S5N7UfxKKFmAKvJ-y5yww2NP9iSdRZkHXdwYLTMqO8bjup8B_KstzYmh5BHy0uF1/exec";

// Local staging root directory for direct file staging & offline/local testing
export const LOCAL_SYNC_DIR = path.join(
  __dirname,
  "../uploads/drive_sync",
  TARGET_DRIVE_FOLDER_ID,
);

export const VIDEOS_SUBDIR = path.join(LOCAL_SYNC_DIR, "Videos");
export const DOCUMENTS_SUBDIR = path.join(LOCAL_SYNC_DIR, "Documents");
export const SPREADSHEETS_SUBDIR = path.join(LOCAL_SYNC_DIR, "Spreadsheets");

// Ensure dedicated subfolders exist
[LOCAL_SYNC_DIR, VIDEOS_SUBDIR, DOCUMENTS_SUBDIR, SPREADSHEETS_SUBDIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

/**
 * Initialize Google Drive API Client
 * Supports Service Account Key file / JSON string, or OAuth2 Refresh Token
 */
export const getDriveClient = () => {
  try {
    // 0. Auto-detect service-account.json in server root if not explicitly in env
    const defaultKeyPath = path.join(__dirname, "../service-account.json");
    const keySource = process.env.GOOGLE_SERVICE_ACCOUNT_KEY || (fs.existsSync(defaultKeyPath) ? defaultKeyPath : null);

    // 1. Service Account Key JSON provided via env or file
    if (keySource) {
      let credentials;
      try {
        credentials = JSON.parse(keySource);
      } catch {
        if (fs.existsSync(keySource)) {
          credentials = JSON.parse(
            fs.readFileSync(keySource, "utf-8"),
          );
        }
      }
      if (credentials) {
        const auth = new google.auth.GoogleAuth({
          credentials,
          scopes: ["https://www.googleapis.com/auth/drive"],
        });
        return google.drive({ version: "v3", auth });
      }
    }

    // 2. OAuth2 Refresh Token provided via env
    if (
      process.env.GOOGLE_CLIENT_ID &&
      process.env.GOOGLE_CLIENT_SECRET &&
      process.env.GOOGLE_REFRESH_TOKEN
    ) {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
      );
      oauth2Client.setCredentials({
        refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
      });
      return google.drive({ version: "v3", auth: oauth2Client });
    }

    return null;
  } catch (error) {
    console.warn("Google Drive API Auth Warning:", error.message);
    return null;
  }
};

/**
 * Finds or creates a subfolder in Google Drive (e.g. 'Videos', 'Documents', 'Spreadsheets')
 */
export const getOrCreateDriveSubfolder = async (folderName, parentFolderId = TARGET_DRIVE_FOLDER_ID) => {
  const drive = getDriveClient();
  if (!drive) {
    return { folderId: `local-${folderName.toLowerCase()}`, folderName };
  }

  try {
    const query = `'${parentFolderId}' in parents and name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const existing = await drive.files.list({
      q: query,
      fields: "files(id, name)",
    });

    if (existing.data.files && existing.data.files.length > 0) {
      return { folderId: existing.data.files[0].id, folderName };
    }

    const fileMetadata = {
      name: folderName,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentFolderId],
    };

    const folder = await drive.files.create({
      resource: fileMetadata,
      fields: "id, name",
    });

    return { folderId: folder.data.id, folderName };
  } catch (error) {
    console.warn(`[Drive] Could not get/create remote subfolder ${folderName}:`, error.message);
    return { folderId: `local-${folderName.toLowerCase()}`, folderName };
  }
};

/**
 * Upload a file directly to Google Drive under a specific subfolder (e.g. Videos, Documents, Spreadsheets)
 */
export const uploadToGoogleDrive = async ({
  filePath,
  fileName,
  mimeType,
  folderType = "Videos", // "Videos" | "Documents" | "Spreadsheets"
  teamId,
  parentFolderId = TARGET_DRIVE_FOLDER_ID,
}) => {
  // Option A: Google Apps Script Web App Webhook (no service account needed)
  if (APPS_SCRIPT_URL) {
    try {
      const fileStats = fs.statSync(filePath);
      const totalBytes = fileStats.size;

      if (totalBytes > 15 * 1024 * 1024) {
        // Large file (e.g. 47 MB pitch video): Upload in 6 MB chunks to bypass Google Apps Script 50 MB body limit
        const chunkSize = 6 * 1024 * 1024;
        const totalChunks = Math.ceil(totalBytes / chunkSize);
        const cleanTeam = (teamId || "team").replace(/[^a-zA-Z0-9_-]/g, "");
        const uploadId = `up_${cleanTeam}_${Date.now()}`;
        const fd = fs.openSync(filePath, "r");
        let lastResult = null;

        for (let i = 0; i < totalChunks; i++) {
          const buffer = Buffer.alloc(Math.min(chunkSize, totalBytes - i * chunkSize));
          fs.readSync(fd, buffer, 0, buffer.length, i * chunkSize);
          const base64Chunk = buffer.toString("base64");

          let chunkSuccess = false;
          for (let retry = 0; retry < 3; retry++) {
            try {
              const resp = await fetch(APPS_SCRIPT_URL, {
                method: "POST",
                headers: { "Content-Type": "text/plain;charset=utf-8" },
                redirect: "follow",
                body: JSON.stringify({
                  action: "upload_chunk",
                  uploadId,
                  teamId,
                  fileName,
                  mimeType,
                  folderType,
                  chunkIndex: i,
                  totalChunks,
                  base64Chunk,
                }),
              });
              const data = await resp.json();
              if (data && (data.success || data.status === "chunk_received")) {
                chunkSuccess = true;
                if (i === totalChunks - 1) {
                  lastResult = data;
                }
                break;
              }
            } catch (chunkErr) {
              console.warn(`[Drive Chunk ${i + 1}/${totalChunks}] attempt ${retry + 1} notice:`, chunkErr.message);
              if (retry < 2) {
                await new Promise((r) => setTimeout(r, 1500 * (retry + 1)));
              }
            }
          }

          if (!chunkSuccess) {
            console.warn(`[Drive Chunk ${i + 1}/${totalChunks}] Failed after 3 retries.`);
            break;
          }
        }
        fs.closeSync(fd);

        if (lastResult && (lastResult.fileId || lastResult.webViewLink)) {
          return {
            synced: true,
            fileId: lastResult.fileId,
            webViewLink: lastResult.webViewLink,
            driveFolderId: parentFolderId,
          };
        }
      } else {
        // Small file (≤ 15 MB, e.g. PDF deck): Upload directly in 1 request
        const fileBuffer = fs.readFileSync(filePath);
        const base64Data = fileBuffer.toString("base64");
        const resp = await fetch(APPS_SCRIPT_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          redirect: "follow",
          body: JSON.stringify({
            action: "upload",
            fileName,
            mimeType,
            base64Data,
            folderType,
            teamId,
            parentFolderId,
          }),
        });

        const data = await resp.json();
        if (data && (data.success || data.fileId)) {
          return {
            synced: true,
            fileId: data.fileId,
            webViewLink: data.webViewLink,
            driveFolderId: parentFolderId,
          };
        }
      }
    } catch (scriptErr) {
      console.warn("[Drive Apps Script Note]:", scriptErr.message);
    }
  }

  // Option B: Google Cloud Service Account or OAuth2 Client
  const drive = getDriveClient();
  if (!drive) {
    return {
      synced: false,
      message: `Drive API credentials not set. File safely stored in local sync folder (${folderType}).`,
      driveFolderId: parentFolderId,
    };
  }

  try {
    // Resolve subfolder in Drive
    const subfolder = await getOrCreateDriveSubfolder(folderType, parentFolderId);
    const targetParentId = subfolder.folderId.startsWith("local-") ? parentFolderId : subfolder.folderId;

    const fileMetadata = {
      name: fileName,
      parents: [targetParentId],
    };
    const media = {
      mimeType,
      body: fs.createReadStream(filePath),
    };

    const response = await drive.files.create({
      resource: fileMetadata,
      media,
      fields: "id, name, webViewLink, webContentLink",
    });

    return {
      synced: true,
      fileId: response.data.id,
      webViewLink: response.data.webViewLink,
      webContentLink: response.data.webContentLink,
      driveFolderId: targetParentId,
    };
  } catch (error) {
    console.error("Google Drive Upload Error:", error.message);
    return {
      synced: false,
      error: error.message,
      driveFolderId: parentFolderId,
    };
  }
};

/**
 * Sync all files currently stored in local staging directories to Google Drive
 */
export const syncAllStagedFilesToDrive = async () => {
  const categories = [
    { dir: VIDEOS_SUBDIR, type: "Videos", mime: "video/mp4" },
    { dir: DOCUMENTS_SUBDIR, type: "Documents", mime: "application/pdf" },
    { dir: SPREADSHEETS_SUBDIR, type: "Spreadsheets", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  ];

  const results = [];
  for (const cat of categories) {
    if (!fs.existsSync(cat.dir)) continue;
    const fileList = fs.readdirSync(cat.dir);
    for (const f of fileList) {
      if (f.startsWith(".") || f.endsWith(".gitkeep")) continue;
      const fullPath = path.join(cat.dir, f);
      const res = await uploadToGoogleDrive({
        filePath: fullPath,
        fileName: f,
        mimeType: cat.mime,
        folderType: cat.type,
      });
      results.push({ file: f, category: cat.type, ...res });
    }
  }
  return results;
};

/**
 * Purge all files (Videos, Documents) and reset master spreadsheet in Google Drive
 */
export const purgeGoogleDriveRemote = async () => {
  // Option A: Google Apps Script Web App Webhook
  if (APPS_SCRIPT_URL) {
    try {
      const resp = await fetch(APPS_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        redirect: "follow",
        body: JSON.stringify({
          action: "purge_all",
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (data && data.success) {
        console.log("[Drive Purge] Successfully purged Drive files and sheet via Apps Script webhook.");
        return { success: true, data };
      }
    } catch (err) {
      console.warn("[Drive Purge] Apps Script Webhook error:", err.message);
    }
  }

  // Option B: Google Cloud Service Account or OAuth2 Client (if credentials present)
  const drive = getDriveClient();
  if (drive) {
    try {
      const subfolders = ["Videos", "Documents"];
      for (const sf of subfolders) {
        const query = `'${TARGET_DRIVE_FOLDER_ID}' in parents and name = '${sf}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const res = await drive.files.list({ q: query, fields: "files(id, name)" });
        if (res.data.files && res.data.files.length > 0) {
          const folderId = res.data.files[0].id;
          const filesInFolder = await drive.files.list({
            q: `'${folderId}' in parents and trashed = false`,
            fields: "files(id, name)",
          });
          if (filesInFolder.data.files) {
            for (const f of filesInFolder.data.files) {
              await drive.files.update({ fileId: f.id, resource: { trashed: true } });
            }
          }
        }
      }
      return { success: true, message: "Drive files purged via Drive API client" };
    } catch (apiErr) {
      console.warn("[Drive Purge] Drive API purge error:", apiErr.message);
    }
  }

  return { success: false, message: "No Drive purge mechanism available" };
};

/**
 * HTTP 206 Partial Content Video Range Streamer
 * Allows smooth seeking, scrub, and fast start for judges in the Juryza Hub
 */
export const streamVideoFile = (filePath, req, res) => {
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ message: "Video file not found on server" });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const contentType = filePath.toLowerCase().endsWith(".mp3") ? "audio/mpeg" : "video/mp4";

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (start >= fileSize) {
      res.status(416).send(`Requested range not satisfiable\n${start} >= ${fileSize}`);
      return;
    }

    const chunksize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });
    const head = {
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunksize,
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
    };

    res.writeHead(206, head);
    file.pipe(res);
  } else {
    const head = {
      "Content-Length": fileSize,
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
    };
    res.writeHead(200, head);
    fs.createReadStream(filePath).pipe(res);
  }
};
