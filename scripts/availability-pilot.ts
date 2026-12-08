import { observeAvailability } from "../src/lib/availability-pilot";

observeAvailability().then(report => console.log("VIGIE_SAMPLE " + JSON.stringify(report)));
