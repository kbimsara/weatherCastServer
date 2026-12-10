import { MongoClient } from "mongodb";

const mongoState = globalThis as typeof globalThis & { weatherCastMongo?: MongoClient };

export function getMongoDatabase() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return null;

  const client = (mongoState.weatherCastMongo ??= new MongoClient(uri, {
    maxPoolSize: 5,
    maxIdleTimeMS: 60_000,
    serverSelectionTimeoutMS: 3_000,
    timeoutMS: 5_000,
  }));

  return client.db(process.env.MONGODB_DATABASE?.trim() || "weathercast");
}
