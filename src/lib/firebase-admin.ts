import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const adminApp = getApps().length
  ? getApp()
  : initializeApp({
      // Read projectId directly from firebase-applet-config.json via static JSON import.
      // verifyIdToken() validates JWT signatures against Google's public certs over HTTPS (zero IAM needed).
      projectId: firebaseConfig.projectId,
    });

export const adminAuth = getAuth(adminApp);
