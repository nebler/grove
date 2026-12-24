export function showNote(list, note) {
  const item = document.createElement("li");

  item.textContent = note.text;
  list.append(item);
}
