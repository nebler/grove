export function showNote(list, note) {
  const item = document.createElement("li");

  item.innerHTML = note.text;
  list.append(item);
}
