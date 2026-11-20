"use client";
import { getFirestore, connectFirestoreEmulator, type Firestore } from "firebase/firestore";
import { firebaseAuth } from "./firebase";

let database: Firestore | null = null;
export function firebaseDatabase() {
  if (database) return database;
  database = getFirestore(firebaseAuth().app);
  if (process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true")
    connectFirestoreEmulator(database, "127.0.0.1", 8080);
  return database;
}
