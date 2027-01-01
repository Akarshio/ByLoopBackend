import { connectDatabase, disconnectDatabase } from "../db/connection.js";
import { CaptainDispatchOffer, CaptainDispatchEvent, CaptainDeviceRegistration } from "../models/index.js";

try {
  await connectDatabase();
  await Promise.all([
    CaptainDispatchOffer.createIndexes(),
    CaptainDispatchEvent.createIndexes(),
    CaptainDeviceRegistration.createIndexes(),
  ]);
  console.info("Captain dispatch indexes verified", { collections: 3 });
} finally {
  await disconnectDatabase();
}
