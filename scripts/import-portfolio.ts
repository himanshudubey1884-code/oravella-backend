import { documents, saveDocument } from "../src/content";
import sharp from "sharp";
import { db, transaction, audit, closeDatabase } from "../src/db";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
const titles = [
  "Glossy straight lengths",
  "Sleek chestnut finish",
  "Soft brunette waves",
  "Face-framing layers",
  "Copper tones in sunlight",
  "Short layered blowout",
  "Long smooth layers",
  "Hair wash at the basin",
  "Bouncy blow-dry",
  "Soft curls and volume",
  "Burgundy highlights",
  "Natural dark waves",
  "Warm layers at reception",
  "Caramel waves",
  "Chestnut waves",
  "Cool blonde highlights",
];
const numbers = [
  3971, 3972, 3973, 3974, 3975, 3976, 3977, 3978, 3980, 3981, 3982, 3983, 3984,
  3985, 3986, 3987,
];
async function run() {
  const images = [];
  for (const [i, n] of numbers.entries()) {
    const name = "Orvella " + n + " - " + titles[i] + ".webp";
    let id = (await db().prepare("SELECT id FROM media WHERE name=?").get(name))
      ?.id;
    if (!id) {
      const photo = sharp(
        join(
          process.argv.slice(2).find(arg => arg !== "--apply") || join(process.env.HOME!, "Downloads"),
          "IMG_" + n + ".PNG",
        ),
      );
      const { width, height } = await photo.metadata();
      const social = [3978, 3986, 3987].includes(n);
      const { data, info } = await photo
        .extract({
          left: 0,
          top: social ? 0 : Math.ceil(height * 0.09),
          width,
          height: Math.floor(height * (social ? 0.9 : 0.82)),
        })
        .resize({ width: 960, withoutEnlargement: true })
        .webp({ quality: 84 })
        .toBuffer({ resolveWithObject: true });
      id = randomUUID();
      await db()
        .prepare(
          "INSERT INTO media (id,name,alt,mime,size,width,height,bytes) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          String(id),
          name,
          titles[i] + " at Orvella Salon, Lajpat Nagar",
          "image/webp",
          data.length,
          info.width,
          info.height,
          data,
        );
      await audit("Portfolio import", "Uploaded image", name);
    }
    images.push({
      image: "/api/cms/media/" + id,
      title: titles[i],
      year: String(i + 1).padStart(2, "0") + " — Hair",
      text: titles[i] + " at Orvella Salon in Lajpat Nagar II, New Delhi.",
    });
  }
  console.log(images.length, "images in library");
  if (!process.argv.includes("--apply")) return;
  const pages: Record<string, string[]> = {
    home: [
      "Unisex Hair & Beauty Salon in Lajpat Nagar | Orvella",
      "Visit Orvella Salon in Lajpat Nagar II, New Delhi for haircuts, colour, keratin, skincare, nail art and bridal makeup. Browse services and request an appointment.",
    ],
    about: [
      "About Orvella | Unisex Salon in Lajpat Nagar II",
      "Meet the team and explore the salon, styling stations and nail studio at Orvella in South Delhi.",
    ],
    services: [
      "Haircuts, Balayage & Keratin in Lajpat Nagar | Orvella",
      "Compare haircuts, global hair colour, balayage, keratin, hair Botox, makeup and nail services with prices at Orvella Salon.",
    ],
    bridal: [
      "Bridal Makeup Salon in Lajpat Nagar | Orvella",
      "Compare engagement and wedding packages, hair styling, draping and trial options with a bridal makeup artist in Lajpat Nagar.",
    ],
    gallery: [
      "Hair Colour & Haircut Gallery | Orvella Salon, New Delhi",
      "Explore Orvella’s client looks, from caramel waves and burgundy highlights to layered haircuts and sleek blowouts.",
    ],
    contact: [
      "Book a Salon Appointment in Lajpat Nagar II | Orvella",
      "Find Orvella Salon near Amar Colony in South Delhi. Check opening hours, get directions or request an appointment by phone, WhatsApp or online.",
    ],
  };
  const edits: Record<string, (d: any) => void> = {
    "section/gallery/hero": (d) => {
      d.images = images;
      Object.assign(d.copy, {
        text3: "Orvella Salon · Lajpat Nagar",
        text4: "Hair",
        text5: "Gallery",
        text6:
          "Explore cuts, colour and styling from our salon. Select a photograph for a closer look.",
      });
    },
    "section/gallery/grid": (d) => {
      d.images = [...images].reverse();
      d.copy.text5 =
        "Explore the details of each haircut and colour. Tap a frame to zoom in.";
    },
    "section/home/intro": (d) => {
      d.headline = "A unisex salon in Lajpat Nagar II, New Delhi.";
      d.collage.forEach((x: any, i: number) => {
        const photo = images[[5, 10, 9][i % 3]];
        x.src = photo.image;
        x.alt = photo.title;
      });
    },
    "section/home/hero": (d) => {
      d.media = {...d.media, salonChandelier: images[9].image};
      d.copy.text1 = "Hair & beauty salon in Lajpat Nagar II";
      d.copy.text5 =
        "Haircuts, colour, skincare, nails and bridal makeup at Orvella Salon in South Delhi.";
    },
    "section/services/menu": (d) => {
      [5, 2, 0].forEach((n, i) => (d.items[i].image = images[n].image));
    },
    "section/bridal/hero": (d) =>
      (d.copy.text1 = "Bridal makeup salon in Lajpat Nagar"),
    "section/about/hero": (d) =>
      (d.copy.text1 = "Our hair salon in Lajpat Nagar"),
    "section/contact/hero": (d) =>
      (d.copy.text1 = "Visit Orvella Salon · Lajpat Nagar II"),
  };
  for (const [key, [title, description]] of Object.entries(pages))
    edits["page/" + key] = (d) => Object.assign(d, { title, description });
  await transaction(async () => {
    for (const doc of await documents()) {
      const edit = edits[doc.id];
      if (!edit) continue;
      const data = structuredClone(doc.draft);
      edit(data);
      if (JSON.stringify(data) === JSON.stringify(doc.draft)) continue;
      if (JSON.stringify(doc.draft) !== JSON.stringify(doc.published))
        throw Error("Unpublished edits in " + doc.id);
      await saveDocument(doc.id, data, doc.version, "Portfolio import", true);
      console.log(doc.id);
    }
  });
}
run().finally(closeDatabase);
