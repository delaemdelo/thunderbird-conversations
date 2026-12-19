/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { getInitials } from "../esmodules/utils.mjs";
import { messageActions } from "./reducerMessages.mjs";

/**
 * Remote avatar fallbacks, applied automatically when the address book has
 * no photo for the contact. Transparent to the user.
 *
 * Gravatar/Libravatar key on the SHA-256 of the lowercased email address.
 * The favicon fallback only exposes the domain, not the address.
 */
function sha256Hex(str) {
  if (!globalThis.crypto?.subtle) {
    // Not a secure context — skip the hash-based services, the favicon
    // fallback (no hashing needed) will still be tried.
    return Promise.reject(new Error("crypto.subtle unavailable"));
  }
  return crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(str))
    .then((buf) =>
      Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
    );
}

/**
 * Candidate avatar URLs for the email, in priority order.
 *
 * @param {string} email
 */
function remoteAvatarCandidates(email) {
  if (!email || !email.includes("@")) {
    return Promise.resolve([]);
  }
  let hash = sha256Hex(email.trim().toLowerCase());
  let domain = email.split("@")[1].toLowerCase();
  return hash.then((h) => [
    `https://gravatar.com/avatar/${h}?d=404&s=48`,
    `https://seccdn.libravatar.org/avatar/${h}?d=404&s=48`,
    `https://icons.duckduckgo.com/ip3/${domain}.ico`,
  ]);
}

/**
 * Tries to load a remote avatar for the email. Resolves with the first URL
 * Probe-loads a URL as an image in the current document context. Resolves
 * with the URL if it actually renders, rejects otherwise. This guarantees
 * the UI never receives an avatar that shows up as a gray circle.
 */
function probeImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(url);
    img.onerror = () => reject(new Error(`image failed: ${url}`));
    img.src = url;
  });
}

/**
 * Fetches the URL via the background script, which has host_permissions for
 * the avatar hosts, and returns it as a data URL.
 */
function fetchViaBackground(url) {
  return browser._background
    .request({ type: "fetchAvatar", payload: { url } })
    .then((dataUrl) => {
      if (!dataUrl) {
        throw new Error("fetch failed");
      }
      return dataUrl;
    });
}

function loadRemoteAvatar(email) {
  return remoteAvatarCandidates(email)
    .then(
      (candidates) =>
        candidates.reduce(
          (chain, url) =>
            chain.catch(() =>
              // 1. Try loading the remote URL directly (works when the
              // document has no CSP blocking remote images).
              probeImage(url)
                // 2. Fall back to a data URL fetched by the background
                // script (bypasses CSP). The probe verifies the data URL
                // actually renders before we use it.
                .catch(() => fetchViaBackground(url).then(probeImage))
            ),
          Promise.reject()
        )
    )
    .catch((ex) => {
      console.debug(
        "conversations: no remote avatar for",
        email,
        ex?.message ?? ""
      );
      return null;
    });
}


/**
 * Adds necessary information for display contacts.
 *
 * @param {object} root0
 * @param {object} root0.contact
 *   The contact details from the ContactManager.
 * @param {string} root0.email
 *   The associated email for the contact.
 * @param {string} root0.field
 *   The field of the email the contact is in, e.g. from, to, cc etc.
 * @param {string} root0.nameFromEmail
 *   The name from the email address.
 * @param {boolean} root0.showCondensed
 *   Whether or not to show condensed names.
 */
async function enrichWithDisplayData({
  contact = {},
  email,
  field,
  nameFromEmail,
  showCondensed,
}) {
  // `name` is the only attribute that depend on `position`
  let name = contact.name || nameFromEmail || email;
  if (contact.identityId !== undefined) {
    name =
      field === "from"
        ? browser.i18n.getMessage("message.meFromMeToSomeone")
        : browser.i18n.getMessage("message.meFromSomeoneToMe");
  }
  const displayEmail = name != email ? email : "";
  const skipEmail = contact.contactId !== undefined && showCondensed;
  let data = {
    colorStyle: { backgroundColor: contact.color },
    contactId: contact.contactId,
    displayEmail: skipEmail ? "" : displayEmail,
    email,
    identityId: contact.identityId,
    initials: getInitials(name),
    name,
    readOnly: contact.readOnly,
  };
  return data;
}

/**
 * Walk through each message in `msgData` and fetch details about
 * each contact. When the details are fetched, merge them into the
 * message object itself.
 *
 * @param {object[]} msgData
 */
export async function mergeContactDetails(msgData) {
  let showCondensed = await browser.conversations.getCorePref(
    "mail.showCondensedAddresses"
  );

  let port = browser.runtime.connect({ name: "contacts" });

  let expectedContacts = new Map();

  function receiveContact(msg) {
    if (msg.type != "contactDetails") {
      return;
    }
    let resolve = expectedContacts.get(msg.for);
    if (resolve) {
      resolve(msg.contact);
    }
  }
  port.onMessage.addListener(receiveContact);

  // Build a map of all the contacts in the thread and de-dupe to avoid
  // hitting the cross-process messaging more than necessary.
  let contactMap = new Map();
  for (const message of msgData) {
    if (!("parsedLines" in message)) {
      continue;
    }

    for (const contacts of Object.values(message.parsedLines)) {
      for (const contact of contacts) {
        if (contact.email == undefined || contactMap.has(contact.email)) {
          continue;
        }
        let promise = new Promise((resolve, reject) => {
          expectedContacts.set(contact.email, resolve);
          port.postMessage({
            type: "contactDetails",
            payload: contact,
          });
        });
        contactMap.set(
          contact.email,
          // This is designed to not await on the request. However, in the
          // Thunderbird betas around TB 90 / 91, performing multiple requests
          // at the same time would break if an LDAP address book is loaded due
          // to https://bugzilla.mozilla.org/show_bug.cgi?id=1716861
          //
          // Once that is fixed, we should investigate making these happen
          // in parallel again. The performance impact probably isn't massive,
          // but did seem to be more stable.
          await promise
        );
      }
    }
  }

  port.onMessage.removeListener(receiveContact);
  port.disconnect();

  for (const message of msgData) {
    if (!("parsedLines" in message)) {
      continue;
    }
    // We want to fetch the detailed data about every contact in the `parsedLines` object.
    // So fetch all the data upfront.
    for (const [field, contacts] of Object.entries(message.parsedLines)) {
      const contactData = await Promise.all(
        contacts.map(async (contact) => [
          await contactMap.get(contact.email),
          // We need to keep the raw email around to format the data correctly
          contact.email,
          contact.name,
        ])
      );
      const formattedData = await Promise.all(
        contactData.map(([contact, email, name]) => {
          let data = enrichWithDisplayData({
            contact,
            email,
            field,
            nameFromEmail: name,
            showCondensed,
          });

          return data;
        })
      );
      // There is only ever one email in the `from` field. All the others are arrays.
      if (field == "from") {
        message[field] = formattedData[0];
      } else {
        message[field] = formattedData;
      }
    }

    message.multipleRecipients = hasMultipleRecipients(message);
  }
}

/**
 * Determines if a message has multiple recipients or not. Filters out contacts
 * which have an identity, as they are from the active user.
 *
 * @param {object} message
 *   The message to check the contacts within.
 * @returns {boolean}
 *   Returns true if there is more than one recipient.
 */
function hasMultipleRecipients(message) {
  let seen = new Set();
  let count = 0;
  for (let field of ["from", "to", "cc", "bcc", "replyTo"]) {
    // TODO: The ?? and subsequent !contact currently helps some of the tests to pass.
    let contacts = (field == "from" ? [message[field]] : message[field]) ?? [];
    for (let contact of contacts) {
      if (!contact || contact.identityId) {
        continue;
      }
      if (!seen.has(contact.email)) {
        count++;
      }
      seen.add(contact.email);
    }
  }
  return count > 1;
}

/**
 * Stores Contacts
 */
class ContactMapContainer {
  /**
   * Gets the image for the contact id, loading it if necessary.
   *
   * @param {string} contactId
   */
  async get(contactId) {
    // If we've looked before, don't look again
    if (this.#loaded.has(contactId)) {
      return this.#loaded.get(contactId);
    }

    let pendingLoad = this.#loading.get(contactId);
    if (pendingLoad) {
      return pendingLoad;
    }

    let pendingQueue = this.#queue.get(contactId);
    if (pendingQueue) {
      return pendingQueue.promise;
    }

    // Don't overload the loading
    if (this.#loading.size >= 1) {
      this.#queue.set(contactId, Promise.withResolvers());
      return this.#queue.get(contactId).promise;
    }

    let promise = browser.contacts.getPhoto(contactId).then((file) => {
      let url = file ? URL.createObjectURL(file) : null;
      this.#loaded.set(contactId, url);
      this.#loading.delete(contactId);

      if (this.#queue.size) {
        let [queuedContactId, queuedPromise] = this.#queue
          .entries()
          .next().value;
        this.#queue.delete(queuedContactId);
        queuedPromise.resolve(this.get(queuedContactId));
      }
      return url;
    }, console.error);

    this.#loading.set(contactId, promise);

    return promise;
  }

  /** @type {Map<string, string>} */
  #loaded = new Map();

  /** @type {Map<string, Promise<string>>} */
  #loading = new Map();

  /** @type {Map<string, PromiseWithResolvers<string>>} */
  #queue = new Map();
}

let contactMap = new ContactMapContainer();

/**
 * @param {number} msgId
 * @param {string} contactId
 * @param {object} dispatch
 */
export function getContactPhoto(msgId, contactId, dispatch) {
  contactMap.get(contactId).then((url) => {
    dispatch(
      messageActions.addContactPhoto({
        id: msgId,
        contactId,
        url,
      })
    );
  }, console.error);
}

export async function getContactPhotos(enrichedMsgs, dispatch) {
  for (let msg of enrichedMsgs) {
    let from = msg.from;
    if (!from || from.avatar) {
      continue;
    }

    // Resolve the address-book photo if there is a contact; otherwise fall
    // back to a remote avatar (Gravatar -> Libravatar -> domain favicon),
    // transparently. Works even when the contact is not in the address book
    // (no contactId).
    let urlPromise = from.contactId
      ? contactMap.get(from.contactId).then((url) => {
          return url ?? loadRemoteAvatar(from.email);
        }, console.error)
      : loadRemoteAvatar(from.email);

    urlPromise
      .then((resolvedUrl) => {
        if (!resolvedUrl) {
          return;
        }
        dispatch(
          messageActions.addContactPhoto({
            id: msg.id,
            contactId: from.contactId,
            url: resolvedUrl,
          })
        );
      })
      .catch(console.error);
  }
}
