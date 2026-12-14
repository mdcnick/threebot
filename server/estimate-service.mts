import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { estimateServer, lizSender } from "./estimate-sms.mts";

const address = Object.values(networkInterfaces())
  .flat()
  .find((net) => net?.cidr?.match(/^10\.234\.35\.\d+\/28$/))?.address;
if (!address) throw Error("Missing private integration network");
const secret = (name: string) =>
  readFileSync("/run/secrets/" + name, "utf8").trim();
const send = lizSender(secret("liz.token"));
estimateServer(
  secret("crm.token"),
  new DatabaseSync("/ledger/estimates.sqlite"),
  send,
).listen(3791, address);
